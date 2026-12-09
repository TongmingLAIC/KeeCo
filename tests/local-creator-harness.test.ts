import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema } from '@keeco/config';
import type { KeeCoCreationCandidate, KeeCoCreationRelease } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { expect, it } from 'vitest';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { nativeCreationFiles } from '../apps/api/src/keeco-creation-candidate.js';

it('recovers an unpublished Skill draft and its confirmed revision in KeeCo Creation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creation-recovery-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    personal: {
      dataRoot: join(root, 'data'),
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_creation_recovery'
    },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: root,
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  const makeFiles = (version: string, definition: string) =>
    nativeCreationFiles({
      kind: 'Skill',
      id: 'fixture',
      key: 'isolated-skill',
      name: 'Isolated skill',
      version,
      definition
    });
  const original = makeFiles('1.0.0', 'Return the supplied text.');
  const improved = makeFiles('1.0.1', 'Return the supplied text without changing whitespace.');
  const requests: { tools?: unknown[]; messages?: unknown[] }[] = [];
  const wire = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                files: JSON.stringify(body.messages).includes('Skill/optimize-skill')
                  ? improved
                  : original
              })
            },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
      })
    );
  });
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (url: string, payload?: object, status = 200) => {
      const response = await host!.app.inject({
        method: payload ? 'POST' : 'GET',
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    };

    const database = host.runtime.context.sqliteDatabase;
    const retiredId = newEntityId();
    const retiredBody = JSON.stringify({ status: 'running', cursor: 2 });
    expect(
      (await database.query("SELECT name FROM sqlite_master WHERE name='business_web_workflows'"))
        .rows
    ).toEqual([]);
    // Reproduce an interrupted checkpoint from the retired engine.
    await database.query(`CREATE TABLE business_web_workflows (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
      creation_key TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
      UNIQUE(owner_id, session_id, creation_key))`);
    await database.query('INSERT INTO business_web_workflows VALUES (?, ?, ?, ?, ?, ?)', [
      retiredId,
      boot.owner.userId,
      newEntityId(),
      'retired',
      1,
      retiredBody
    ]);
    await call(`/api/v1/business-workflows/${retiredId}`, undefined, 404);

    const provider = await call(
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'creation-recovery',
        name: 'Creation recovery fixture',
        baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
        apiKey: 'fixture-only'
      },
      201
    );
    const model = await call(
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: 'fixture',
        name: 'Fixture',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat',
        contextLength: 32768,
        maxOutputTokens: 4096
      },
      201
    );
    await call('/api/self/v1/models/default', { defaultModelId: model.data.id });

    const { sessionId } = await call(
      '/api/v1/sessions',
      {
        commandKey: 'creation-recovery',
        title: 'Skill review'
      },
      201
    );
    const rootPath = '/api/v1/keeco-creation';
    const session = `${rootPath}/sessions/${sessionId}`;
    const brief = 'Create a skill that repeats text.';
    const review: KeeCoCreationCandidate = await call(`${session}/candidates`, {
      kind: 'Skill',
      baseId: null,
      brief
    });
    expect(review).toMatchObject({ brief, release: null });
    expect(review.files).toEqual(original);
    expect((await call(`${rootPath}/sources?kind=Skill`)).sources).toEqual([]);
    await call(`${rootPath}/sessions/${newEntityId()}/candidate`, undefined, 404);

    await host.close();
    host = await startPersonalLocal(config, options);
    expect(requests).toHaveLength(1);
    expect((await call(`${session}/candidate`)).candidate).toEqual(review);
    expect(
      (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT owner_id, version, body FROM business_web_workflows WHERE id=?',
          [retiredId]
        )
      ).rows
    ).toEqual([{ owner_id: boot.owner.userId, version: 1, body: retiredBody }]);
    await call(`/api/v1/business-workflows/${retiredId}`, undefined, 404);

    const released: KeeCoCreationRelease = await call(
      `${session}/candidates/${review.id}/publish`,
      { digest: review.digest }
    );
    const revision: KeeCoCreationCandidate = await call(`${session}/candidates`, {
      kind: 'Skill',
      baseId: released.id,
      brief: 'Preserve all whitespace.'
    });
    expect(revision.files).toEqual(improved);
    expect(revision.changes).toContainEqual({
      path: original[1]!.path,
      before: original[1]!.text,
      after: improved[1]!.text
    });
    expect(revision.release).toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests.every(({ tools }) => !tools?.length)).toBe(true);

    const adopted: KeeCoCreationRelease = await call(
      `${session}/candidates/${revision.id}/publish`,
      { digest: revision.digest }
    );
    expect(adopted.resourceId).toBe(released.resourceId);
    expect(adopted.revisionId).not.toBe(released.revisionId);
    await host.close();
    host = await startPersonalLocal(config, options);

    expect((await call(`${session}/candidate`)).candidate).toMatchObject({
      id: revision.id,
      release: adopted
    });
    expect((await call(`${rootPath}/sources?kind=Skill`)).sources).toContainEqual({
      kind: 'Skill',
      resourceId: adopted.resourceId,
      revisionId: adopted.revisionId,
      title: adopted.title
    });
    expect(requests).toHaveLength(2);
  } finally {
    await host?.close();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
