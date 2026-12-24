import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import type { RunRecord } from '@keeco/agent-runtime';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { InMemoryCredentialStore, credentialKey } from '@keeco/credentials';
import {
  ConnectionInvocationService,
  ConnectorRegistry,
  EgressService,
  setConnectionModuleAccess,
  type ConnectionCoreStore
} from '@keeco/connections';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { feishuAttachments } from '../apps/api/src/feishu-attachments.js';
import { createFeishuBotConnector } from '../packages/plugins/src/modules/feishu/provider/bot-attachment.js';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { catalogByName } from '../packages/plugins/src/modules/feishu/provider/catalog.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';

it('limits Feishu transfers to admitted owner attachments, revalidates the Run and publishes immutable file IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-attachment-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const { tenantId, userId } = await ensureTestLocalOwner(db);
    const actor = { tenantId, userId };
    const meta = await openSqliteArtifactMetaStore(db);
    const files = new DocumentHostAttachments(
      new ArtifactService(meta, new FsBlobStore(join(root, 'blobs'))),
      meta
    );
    const file = {
      name: 'a.pdf',
      mediaType: 'application/pdf',
      content: Buffer.from([0, 255, 12, 248])
    };
    const original = await files.publish(actor, { id: 'original', ...file });
    const other = await files.publish(actor, { id: 'unrelated', ...file });
    const run = {
      id: newEntityId(),
      tenantId,
      status: 'running',
      leaseGeneration: 1,
      binding: { closureDigest: 'sealed' },
      input: {
        principal: { subject: { kind: 'user', id: userId } },
        sessionContext: { sessionId: 'session', sections: [{ role: 'input', inputId: 'current' }] }
      }
    } as unknown as RunRecord;
    let live = true;
    const calls: string[] = [];
    const bridge = feishuAttachments({
      files,
      store: {
        getRun: async () => run,
        revalidateSessionRun: async () => ({ ok: live })
      } as Parameters<typeof feishuAttachments>[0]['store'],
      inputs: {
        getInput: async () => ({
          id: 'current',
          sessionId: 'session',
          actorType: 'human',
          actorId: userId,
          tenantId,
          attachmentVersionIds: [original.artifactId!]
        })
      },
      guard: async (_run, scope, cap, validate, task) => {
        expect(scope).toEqual(actor);
        calls.push(cap);
        await validate();
        return task();
      }
    });
    const get = (name: string, route = 'catalog-write', attachmentId = original.artifactId) =>
      bridge(run, 'feishu-mcp', route, { name, arguments: { attachmentId } }, 'sealed-id');
    expect(get('drive.files.upload_attachment')).toBeUndefined();
    const selected = get('drive.files.upload_attachment', 'catalog-sensitive')!;
    const bot = bridge(
      run,
      'feishu-bot',
      'send-attachment',
      { attachmentId: original.artifactId },
      'sealed-id'
    )!;
    expect(
      bridge(run, 'feishu-bot', 'other', { attachmentId: original.artifactId }, 'sealed-id')
    ).toBeUndefined();
    await expect(bot.read!(original.artifactId!)).resolves.toEqual(file);
    await expect(bot.read!(other.artifactId!)).rejects.toThrow();
    expect(bot.publish).toBeUndefined();
    await expect(selected.read!(original.artifactId!)).resolves.toEqual(file);
    await expect(selected.read!(other.artifactId!)).rejects.toThrow();
    await expect(
      get('drive.files.upload_attachment', 'catalog-sensitive', other.artifactId)!.read!(
        other.artifactId!
      )
    ).rejects.toThrow();
    const sink = get('drive.files.download_attachment')!;
    const first = await sink.publish!(file);
    expect(await sink.publish!(file)).toEqual(first);
    expect((await files.read(actor, first.attachmentId)).content).toEqual(file.content);
    await expect(sink.publish!({ ...file, content: Buffer.from([2]) })).rejects.toThrow();
    expect(calls).toContain('files.import');
    live = false;
    await expect(bot.revalidate()).rejects.toThrow();
    await expect(selected.revalidate()).rejects.toThrow();
    await expect(sink.publish!(file)).rejects.toThrow();
    await expect(selected.read!(original.artifactId!)).rejects.toThrow();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['desktop', 'web'] as const)(
  'FS-O064 %s authorizes both bot writes and stops if the app or attachment changes after upload',
  async (profile) => {
    const ctx = new Context();
    try {
      const egress = new EgressService(ctx);
      const registry = new ConnectorRegistry();
      const credentials = new InMemoryCredentialStore();
      const scope = { tenantId: newEntityId(), userId: newEntityId() };
      const connectionId = newEntityId();
      const grantedScopes = [
        'tenant:tenant:readonly',
        'im:resource:upload',
        'im:message:send_as_bot'
      ];
      const row = {
        ...scope,
        connectionId,
        providerId: 'feishu',
        providerAppId: newEntityId(),
        externalAccountId: newEntityId(),
        authMethod: 'client-credentials',
        grantedScopes,
        enabledOperations: ['send-attachment'],
        status: 'active',
        credentialRevision: 1,
        expiresAt: null
      };
      await credentials.modifyRecord(
        scope.tenantId,
        credentialKey('connection', connectionId),
        () => ({
          token: 'bot-secret'
        })
      );
      const input = {
        attachmentId: newEntityId(),
        fileName: '发布说明.pdf',
        type: 'file',
        receiveId: 'oc_release'
      };
      const file = {
        name: input.fileName,
        mediaType: 'application/pdf',
        content: Buffer.from('%PDF-1.4\n' + newEntityId())
      };
      const read = vi.fn(async () => file);
      const requests: Request[] = [];
      let afterUpload = () => {};
      let fileAllowed = true;
      let authorized = false;
      registry.provider({
        ...feishuProviderDefinition(),
        transport: {
          prepare: async () => ({
            send: async (req) => {
              requests.push(req);
              if (req.url.endsWith('/im/v1/files')) {
                afterUpload();
                return Response.json({ code: 0, data: { file_key: 'file_v2_only_here' } });
              }
              return Response.json({
                code: 0,
                data: { message_id: 'om_confirmed', msg_type: 'file', chat_id: input.receiveId }
              });
            }
          })
        }
      });
      registry.connector(createFeishuBotConnector());
      const lane = new ConnectionInvocationService({
        registry,
        credentials,
        egress,
        hostFacts: {
          profile,
          platform: 'linux',
          arch: 'arm64',
          publicIngress: false,
          loopbackCallback: false,
          keystore: profile === 'web' ? 'server-kms' : 'keychain',
          clis: {}
        },
        store: {
          connectionOf: async () => row,
          listConnections: async () => [row]
        } as unknown as ConnectionCoreStore,
        authorization: {
          authorize: async () =>
            !authorized
              ? { effect: 'deny', decisionId: newEntityId(), reason: 'user declined' }
              : {
                  effect: 'allow',
                  decisionId: newEntityId(),
                  policyVersion: 'isolated',
                  expiresAt: null,
                  obligations: []
                }
        }
      });
      const call = () =>
        lane.invoke({
          scope,
          connectionId,
          input,
          connectorId: 'feishu-bot',
          operationId: 'send-attachment',
          principal: {
            kind: 'account',
            accountId: newEntityId(),
            scope,
            proof: { kind: 'session', sessionId: newEntityId() }
          },
          call: {
            runId: newEntityId(),
            callId: newEntityId(),
            idempotencyKey: newEntityId(),
            operationVersion: '1.0.0'
          },
          attachments: { read },
          validateResourceAuthority: async () => {
            if (!fileAllowed) throw Error('attachment withdrawn');
          },
          markEffectStarted() {}
        });

      row.authMethod = 'oauth-pkce';
      await expect(call()).rejects.toMatchObject({ code: 'connection_forbidden' });
      row.authMethod = 'client-credentials';
      for (const scope of ['im:resource:upload', 'im:message:send_as_bot']) {
        row.grantedScopes = grantedScopes.filter((s) => s !== scope);
        await expect(call()).rejects.toMatchObject({ code: 'connection_scope' });
      }
      row.grantedScopes = grantedScopes;
      await expect(call()).rejects.toMatchObject({ code: 'authorization_refused' });
      expect(read).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      authorized = true;
      const result = await call();
      expect(read).toHaveBeenCalledWith(input.attachmentId);
      expect(requests.map((req) => req.url)).toEqual([
        'https://open.feishu.cn/open-apis/im/v1/files',
        'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id'
      ]);
      for (const req of requests)
        expect(req.headers.get('authorization')).toBe('Bearer bot-secret');
      const form = await requests[0]!.formData();
      expect(form.get('file_name')).toBe(input.fileName);
      expect(form.get('file_type')).toBe('stream');
      expect(Buffer.from(await (form.get('file') as File).arrayBuffer())).toEqual(file.content);
      expect(await requests[1]!.json()).toEqual({
        receive_id: input.receiveId,
        msg_type: 'file',
        content: '{"file_key":"file_v2_only_here"}',
        uuid: expect.stringMatching(/^[0-9a-f-]{36}$/)
      });
      expect(result.output).toMatchObject({
        message_id: 'om_confirmed',
        identity: 'app',
        chat_id: input.receiveId,
        attachmentId: input.attachmentId
      });
      expect(JSON.stringify([result, egress.auditLog()])).not.toMatch(
        /bot-secret|file_v2_only_here|PDF-1.4/
      );
      requests.length = 0;
      afterUpload = () => {
        fileAllowed = false;
      };
      await expect(call()).rejects.toMatchObject({ code: 'authorization_refused' });
      fileAllowed = true;
      afterUpload = () => {
        row.providerAppId = newEntityId();
      };
      await expect(call()).rejects.toMatchObject({ code: 'connection_forbidden' });
      expect(requests.map((req) => new URL(req.url).pathname)).toEqual([
        '/open-apis/im/v1/files',
        '/open-apis/im/v1/files'
      ]);
    } finally {
      await ctx.fiber.dispose();
    }
  }
);

it('sends a signed mail GET anonymously, audits only its origin and rechecks revocation at dispatch', async () => {
  const ctx = new Context();
  try {
    const egress = new EgressService(ctx);
    const registry = new ConnectorRegistry();
    const credentials = new InMemoryCredentialStore();
    const scope = { tenantId: newEntityId(), userId: newEntityId() };
    const connectionId = newEntityId(),
      name = 'mail.attachments.download';
    const tool = catalogByName.get(name)!;
    const row = {
      ...scope,
      connectionId,
      providerId: 'feishu',
      providerAppId: 'app',
      externalAccountId: 'ext',
      authMethod: 'oauth-pkce',
      grantedScopes: tool.scopes[0],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    };
    await credentials.modifyRecord(
      scope.tenantId,
      credentialKey('connection', connectionId),
      () => ({ token: 'api-secret' })
    );
    await setConnectionModuleAccess(credentials, scope.tenantId, connectionId, tool.id, true);
    const url = 'https://sample.feishu.cn/mail/attachment/example?sig=private';
    const sent: Request[] = [];
    registry.provider({
      ...feishuProviderDefinition(),
      transport: {
        prepare: async () => ({
          send: async (req) => {
            expect(req.headers.get('authorization')).toBe('Bearer api-secret');
            const data = req.url.includes('/attachments/download_url')
              ? { download_urls: [{ attachment_id: 'file', download_url: url }] }
              : {
                  message: {
                    message_id: 'message',
                    attachments: [{ filename: 'file.txt', id: 'file', attachment_type: 1 }]
                  }
                };
            return Response.json({ code: 0, data });
          }
        })
      }
    });
    let revoke = false;
    const mcp = createFeishuMcpConnector();
    registry.connector({
      ...mcp,
      attachmentDownload: {
        accepts: mcp.attachmentDownload!.accepts,
        transport: {
          async prepare() {
            if (revoke)
              await setConnectionModuleAccess(
                credentials,
                scope.tenantId,
                connectionId,
                tool.id,
                false
              );
            return {
              send: async (req) => {
                sent.push(req);
                return new Response('data', { headers: { 'content-type': 'text/plain' } });
              }
            };
          }
        }
      }
    });
    const lane = new ConnectionInvocationService({
      registry,
      credentials,
      egress,
      hostFacts: {
        profile: 'desktop',
        platform: 'linux',
        arch: 'arm64',
        publicIngress: false,
        loopbackCallback: false,
        keystore: 'keychain',
        clis: {}
      },
      store: {
        connectionOf: async () => row,
        listConnections: async () => [row]
      } as unknown as ConnectionCoreStore,
      authorization: {
        authorize: async () => ({
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'isolated',
          expiresAt: null,
          obligations: []
        })
      }
    });
    const publish = vi.fn(async () => ({ attachmentId: newEntityId() }));
    const call = () =>
      lane.invoke({
        scope,
        connectionId,
        connectorId: 'feishu-mcp',
        operationId: 'catalog-write',
        principal: {
          kind: 'account',
          accountId: newEntityId(),
          scope,
          proof: { kind: 'session', sessionId: newEntityId() }
        },
        call: {
          runId: newEntityId(),
          callId: newEntityId(),
          idempotencyKey: 'test',
          operationVersion: '1.0.0'
        },
        input: { name, arguments: { messageId: 'message', attachmentId: 'file' } },
        attachments: { publish },
        markEffectStarted() {}
      });
    const result = await call();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(url);
    expect(sent[0]!.headers.has('authorization')).toBe(false);
    expect(sent[0]!.credentials).toBe('omit');
    expect(sent[0]!.redirect).toBe('manual');
    expect(egress.auditLog()).toContainEqual(
      expect.objectContaining({ url: 'https://sample.feishu.cn', outcome: 'response' })
    );
    expect(JSON.stringify([result, egress.auditLog()])).not.toMatch(/private|api-secret/);
    revoke = true;
    await expect(call()).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  } finally {
    await ctx.fiber.dispose();
  }
});
