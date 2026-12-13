import { createModelProviderFetch } from '@keeco/model-gateway';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';

type Message = { role: string; content?: string; tool_call_id?: string };
type Request = { messages: Message[]; tools?: { function: { name: string } }[] };
type Version = { documentId: string; version: number; digest: string };
function versionOf(value: unknown): Version | undefined {
  if (typeof value === 'string') {
    try {
      return versionOf(JSON.parse(value));
    } catch {
      return;
    }
  }
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  if (
    typeof row.documentId === 'string' &&
    typeof row.version === 'number' &&
    typeof row.digest === 'string'
  )
    return row as Version;
  for (const child of Object.values(row)) {
    const found = versionOf(child);
    if (found) return found;
  }
}

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'accepts one retried HTTP submission, writes Office bytes once, surfaces empty model output and reopens pinned artifacts after restart',
  async () => {
    const loaded = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!loaded.database) throw new Error('Integration database required');
    const schema = `office_use_flow_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    const directory = await mkdtemp(join(tmpdir(), 'keeco-office-flow-'));
    const requests: Request[] = [];
    let emptyResponses = 0;
    const provider = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += String(chunk);
      const body = JSON.parse(raw) as Request;
      requests.push(body);
      const office = body.tools?.find((tool) =>
        ['office_use', 'office.use'].includes(tool.function.name)
      );
      const finish = body.tools?.find((tool) =>
        ['agent_finish', 'agent.finish'].includes(tool.function.name)
      );
      let message: Record<string, unknown> = {
        role: 'assistant',
        content: 'Office flow verification'
      };
      const tool = (name: string, args: unknown, id: string) => ({
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      });
      const discover = body.tools?.find((entry) =>
        ['tools_load', 'tools.load'].includes(entry.function.name)
      );
      if ((!office || !finish) && discover) {
        message = tool(
          discover.function.name,
          { names: ['office.use', 'agent.finish'] },
          'discover-document-tools'
        );
      } else if (office && finish) {
        const receipts = body.messages.filter((entry) => entry.role === 'tool');
        const versions = receipts
          .map((entry) => versionOf(entry.content))
          .filter((entry): entry is Version => !!entry);
        const saved = versions.at(-1);
        if (!saved)
          message = tool(
            office.function.name,
            {
              operation: 'create',
              arguments: { title: 'Full flow verification.txt', format: 'text' }
            },
            'create-document'
          );
        else if (saved.version === 1)
          message = tool(
            office.function.name,
            {
              operation: 'transact',
              arguments: {
                documentId: saved.documentId,
                baseVersion: saved.version,
                baseDigest: saved.digest,
                commands: [
                  {
                    type: 'patchSourceRange',
                    startCharacter: 0,
                    endCharacter: 1,
                    expectedText: '\n',
                    replacement: 'Verified durable content.\n'
                  }
                ]
              }
            },
            'write-document'
          );
        else if (emptyResponses++ === 0)
          message = {
            role: 'assistant',
            content: null,
            reasoning_content: 'The write succeeded; checking delivery.'
          };
        else
          message = tool(
            finish.function.name,
            { status: 'completed', summary: 'Verified durable content.' },
            'finish-document'
          );
      }
      // Match the real provider: the identity arrives once, then argument
      // continuation chunks contain an empty id. Both writes and agent.finish
      // must reach dispatch exactly once through the production SSE parser.
      if (message.tool_calls) {
        const call = (
          message.tool_calls as {
            id: string;
            function: { name: string; arguments: string };
          }[]
        )[0]!;
        response.setHeader('content-type', 'text/event-stream');
        for (const delta of [
          {
            tool_calls: [
              { index: 0, id: call.id, function: { name: call.function.name, arguments: '' } }
            ]
          },
          { tool_calls: [{ index: 0, id: '', function: { arguments: call.function.arguments } }] }
        ])
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        response.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`
        );
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          id: 'fixture-response',
          object: 'chat.completion',
          model: 'fixture',
          choices: [
            { index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        })
      );
    });
    await new Promise<void>((ready) => provider.listen(0, '127.0.0.1', ready));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider socket required');
    let built: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      const config = configSchema.parse({
        database,
        artifacts: { directory },
        logging: { level: 'silent' },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
      });
      built = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const registered = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'office-flow@example.test', password: 'office-flow-fixture-password' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookie = registered.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
      const me = (await built.app.inject({ url: '/api/v1/me', headers: { cookie } })).json<{
        id: string;
      }>();
      const headers = { cookie, 'x-keeco-context': me.id };
      const connection = await built.app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers,
        payload: {
          providerKey: 'office-flow',
          name: 'Office flow fixture',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'fixture-key'
        }
      });
      expect(connection.statusCode, connection.body).toBe(201);
      const model = await built.app.inject({
        method: 'POST',
        url: '/api/v1/models?scope=own',
        headers,
        payload: {
          providerId: connection.json().data.id,
          modelId: 'office-flow',
          upstreamModelId: 'fixture',
          name: 'Office flow fixture'
        }
      });
      expect(model.statusCode, model.body).toBe(201);
      const preference = await built.app.inject({
        method: 'POST',
        url: '/api/v1/models/preference/update',
        headers,
        payload: { modelScope: 'personal', defaultModelId: 'office-flow' }
      });
      expect(preference.statusCode, preference.body).toBe(200);
      const draft = await built.app.inject({
        method: 'POST',
        url: '/api/v1/session-drafts',
        headers,
        payload: {}
      });
      expect(draft.statusCode, draft.body).toBe(201);
      const payload = {
        submissionToken: draft.json().submissionToken,
        kind: 'advance',
        executionOptions: { approvalMode: 'full_access' },
        text: 'Create a text document, write Verified durable content., then finish.'
      };
      const accepted = await Promise.all(
        [0, 1].map(() =>
          built!.app.inject({ method: 'POST', url: '/api/v1/session-inputs', headers, payload })
        )
      );
      for (const response of accepted)
        expect([200, 202], response.body).toContain(response.statusCode);
      const sessionId = accepted[0]!.json().sessionId as string;
      expect(accepted[1]!.json().sessionId).toBe(sessionId);
      expect(accepted[1]!.json().inputId).toBe(accepted[0]!.json().inputId);
      await expect
        .poll(
          async () =>
            (
              await pool.query('SELECT status, failure FROM agent_runs WHERE session_id=$1', [
                sessionId
              ])
            ).rows,
          { timeout: 20000, interval: 100 }
        )
        .toMatchObject([
          {
            status: 'failed',
            failure: {
              code: 'model_unavailable',
              message: 'model provider finished without an answer or tool call'
            }
          }
        ]);
      expect(
        (
          await pool.query('SELECT count(*)::int AS n FROM session_inputs WHERE session_id=$1', [
            sessionId
          ])
        ).rows[0]?.n
      ).toBe(1);
      const calls = (
        await pool.query(
          'SELECT capability_id, kind, status, attempt_count, result FROM agent_calls WHERE run_id IN (SELECT id FROM agent_runs WHERE session_id=$1) ORDER BY created_at',
          [sessionId]
        )
      ).rows;
      const officeCalls = calls.filter((call) => call.capability_id === 'office.use');
      expect(officeCalls).toHaveLength(2);
      expect(officeCalls.map((call) => [call.status, call.attempt_count])).toEqual([
        ['succeeded', 1],
        ['succeeded', 1]
      ]);
      expect(emptyResponses).toBe(1);
      const document = versionOf(officeCalls.at(-1)?.result)!;
      expect(document.version).toBe(2);
      const resourceId = `document:${document.documentId}`;
      const contentUrl = (versionRef: string) =>
        `/api/v1/sessions/${sessionId}/resource-content?${new URLSearchParams({ resourceId, versionRef })}`;
      await expect
        .poll(
          async () => {
            const response = await built!.app.inject({ url: contentUrl('v2'), headers });
            return response.statusCode === 200
              ? 200
              : {
                  status: response.statusCode,
                  body: response.body,
                  links: (
                    await pool.query(
                      'SELECT resource_id, version_ref, relation FROM session_resource_links WHERE session_id=$1',
                      [sessionId]
                    )
                  ).rows
                };
          },
          { timeout: 5000 }
        )
        .toBe(200);
      expect((await built.app.inject({ url: contentUrl('v2'), headers })).body).toBe(
        'Verified durable content.\n'
      );
      expect((await built.app.inject({ url: contentUrl('v1'), headers })).body).toBe('\n');
      await built.app.close();
      built = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const restored = await built.app.inject({
        url: `/api/v1/sessions/${sessionId}/items`,
        headers
      });
      expect(restored.statusCode, restored.body).toBe(200);
      expect(restored.body).toContain('Verified durable content.');
      expect((await built.app.inject({ url: contentUrl('v2'), headers })).body).toBe(
        'Verified durable content.\n'
      );
      expect((await built.app.inject({ url: contentUrl('v1'), headers })).body).toBe('\n');
      expect((await built.app.inject({ url: contentUrl('v2') })).statusCode).toBe(401);
      expect(
        requests.filter((request) =>
          request.tools?.some((tool) => ['office_use', 'office.use'].includes(tool.function.name))
        )
      ).toHaveLength(3);
      // Replaying the same client token after a process restart cannot create
      // another Run or replay either committed Office mutation.
      const replayed = await built.app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers,
        payload
      });
      expect([200, 202], replayed.body).toContain(replayed.statusCode);
      expect(replayed.json().inputId).toBe(accepted[0]!.json().inputId);
      expect(
        (
          await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE session_id=$1', [
            sessionId
          ])
        ).rows[0]?.n
      ).toBe(1);
      const nextDraft = await built.app.inject({
        method: 'POST',
        url: '/api/v1/session-drafts',
        headers,
        payload: {}
      });
      const continued = await built.app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers,
        payload: {
          submissionToken: nextDraft.json().submissionToken,
          sessionId,
          kind: 'advance',
          text: 'Continue using the saved document receipt without editing it.'
        }
      });
      expect([200, 202], continued.body).toContain(continued.statusCode);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                'SELECT status FROM agent_runs WHERE session_id=$1 ORDER BY created_at',
                [sessionId]
              )
            ).rows,
          { timeout: 20000, interval: 100 }
        )
        .toEqual([{ status: 'failed' }, { status: 'succeeded' }]);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM agent_calls WHERE capability_id='office.use' AND run_id IN (SELECT id FROM agent_runs WHERE session_id=$1)",
            [sessionId]
          )
        ).rows[0]?.n
      ).toBe(2);
      const stranger = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'stranger-flow@example.test', password: 'stranger-flow-fixture-password' }
      });
      expect(stranger.statusCode, stranger.body).toBe(201);
      const strangerCookie = stranger.cookies
        .map((entry) => `${entry.name}=${entry.value}`)
        .join('; ');
      const strangerId = (
        await built.app.inject({ url: '/api/v1/me', headers: { cookie: strangerCookie } })
      ).json<{ id: string }>().id;
      const denied = await built.app.inject({
        url: contentUrl('v2'),
        headers: { cookie: strangerCookie, 'x-keeco-context': strangerId }
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain('Verified durable content.');
    } finally {
      await built?.app.close();
      await new Promise<void>((done, reject) =>
        provider.close((error) => (error ? reject(error) : done()))
      );
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  90000
);
