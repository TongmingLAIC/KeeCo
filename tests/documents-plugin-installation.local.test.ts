import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it.each(['desktop', 'mobile'] as const)(
  'prepares original documents on %s with trusted operation availability and plugin policy',
  async (hostProfile) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-documents-plugin-'));
    const key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_documents'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      hostProfile,
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    let host = await startPersonalLocal(config, options);
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_documents=${boot.token}`
      };
      const get = (url: string) => host.app.inject({ url, headers });
      await hostPluginBinding(host, 'documents');
      const item = (await get('/api/v1/standard-plugins/installations'))
        .json()
        .find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/documents'
        );
      const permissions = await get(
        `/api/v1/plugins/installations/${item.installation.id}/permissions`
      );
      expect(permissions.statusCode, permissions.body).toBe(200);
      expect(
        permissions
          .json()
          .capabilities.map((entry: { id: string }) => entry.id)
          .sort()
      ).toEqual([
        'documents.create',
        'documents.defaults',
        'documents.edit',
        'documents.export',
        'documents.read',
        'documents.review',
        'documents.templates'
      ]);
      const invoke = (
        operation: string,
        input: Record<string, unknown>,
        key = 'document-request'
      ) =>
        host.app.inject({
          method: 'POST',
          url: `/api/v1/plugins/deployment:keeco.office.office/tools/${operation}`,
          headers: { ...headers, 'idempotency-key': key },
          payload: { input }
        });
      await expect.poll(async () => (await invoke('capabilities', {})).statusCode).toBe(200);
      const created = await invoke('create', { title: '原文档', format: 'text' });
      expect(created.statusCode, created.body).toBe(hostProfile === 'desktop' ? 200 : 403);
      if (hostProfile === 'desktop') {
        expect((await invoke('create', { title: '原文档', format: 'text' })).json()).toEqual(
          created.json()
        );
        const post = (url: string, payload: Record<string, unknown>) =>
          host.app.inject({ method: 'POST', url, headers, payload });
        const setEnabled = (enabled: boolean) =>
          setHostPluginEnabled(host, item.installation.id, enabled);
        const id = created.json().documentId;
        const word = await invoke(
          'create',
          {
            title: '解析来源',
            format: 'docx',
            plan: {
              kind: 'docx',
              title: '解析来源',
              blocks: [{ type: 'paragraph', text: '不可越权解析的正文' }]
            }
          },
          'parse-source'
        );
        expect(word.statusCode, word.body).toBe(200);
        const makeProject = async (name: string) => {
          const response = await post('/api/v1/projects', { name, commandKey: name });
          expect(response.statusCode, response.body).toBe(200);
          return response.json().project;
        };
        const a = await makeProject('模板项目 A');
        const b = await makeProject('模板项目 B');
        const scoped = (
          project: string,
          operation: string,
          input: Record<string, unknown>,
          key = 'project-' + operation
        ) =>
          host.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project}/templates/${operation}`,
            headers: { ...headers, 'idempotency-key': key },
            payload: { input }
          });
        const save = {
          documentId: word.json().documentId,
          name: '项目周报',
          format: 'docx',
          kind: 'template'
        };
        const savedTemplate = await scoped(a.id, 'savetemplate', save);
        expect(savedTemplate.statusCode, savedTemplate.body).toBe(200);
        const row = savedTemplate.json().result.templates[0];
        expect(row.origin).toBe('project');
        expect((await scoped(a.id, 'listtemplates', {})).json().result.templates).toEqual([row]);
        expect((await scoped(b.id, 'listtemplates', {})).json().result.templates).toEqual([]);
        expect((await scoped(b.id, 'savetemplate', save)).statusCode).toBe(409);
        const template = { templateId: row.templateId, revisionId: row.revisionId };
        expect((await get('/api/v1/office/templates/' + row.templateId)).statusCode).toBe(404);
        expect((await scoped(b.id, 'previewtemplate', { template })).statusCode).toBe(404);
        expect(
          (await invoke('create', { format: 'docx', template }, 'other-library')).statusCode
        ).toBe(404);
        expect(
          (await scoped(b.id, 'confirmtemplate', { revisionId: row.revisionId, purposes: [] }))
            .statusCode
        ).toBe(404);
        expect(
          (await scoped(b.id, 'revoketemplate', { revisionId: row.revisionId })).statusCode
        ).toBe(404);
        const copy = await scoped(a.id, 'create', { title: '项目周报', format: 'docx', template });
        expect(copy.statusCode, copy.body).toBe(200);
        expect(copy.json().result.template).toMatchObject(template);
        expect(
          (await scoped(b.id, 'create', { title: '项目周报', format: 'docx', template })).statusCode
        ).toBe(409);
        expect(
          (await get('/api/v1/files/entry?kind=document&id=' + copy.json().documentId)).json().name
        ).toContain('项目周报');
        const archived = await post('/api/v1/projects/' + a.id + '/update', {
          name: a.name,
          description: '',
          expectedRevision: a.revision,
          lifecycle: 'archived'
        });
        expect(archived.statusCode, archived.body).toBe(200);
        expect(
          (await scoped(a.id, 'create', { title: '项目周报', format: 'docx', template })).statusCode
        ).toBe(403);
        expect((await scoped(a.id, 'listtemplates', {})).statusCode).toBe(200);
        const exported = await invoke(
          'export',
          {
            documentId: word.json().documentId,
            baseVersion: word.json().version,
            baseDigest: word.json().digest
          },
          'parse-export'
        );
        expect(exported.statusCode, exported.body).toBe(200);
        const exportedText = `/api/v1/agent-attachments/text?attachmentId=${exported.json().attachmentId}`;
        const initialText = await get(exportedText);
        expect(initialText.statusCode, initialText.body).toBe(200);
        expect(initialText.body).toContain('不可越权解析的正文');
        expect(
          (await get(`/api/v1/files/entry?kind=document&id=${id}`)).json().preview
        ).toBeDefined();
        await setEnabled(false);
        const parsed = await get(
          `/api/v1/agent-attachments/text?attachmentId=${exported.json().attachmentId}`
        );
        expect(parsed.statusCode, parsed.body).toBe(503);
        expect((await get('/api/v1/files?type=document')).statusCode).toBe(200);
        const deniedPreview = await get(`/api/v1/files/entry?kind=document&id=${id}`);
        expect(deniedPreview.statusCode, deniedPreview.body).toBe(503);
        expect(
          (
            await post('/api/v1/files/operations', {
              action: 'copy',
              source: { kind: 'document', id },
              parentId: null
            })
          ).statusCode
        ).toBe(503);
        await setEnabled(true);
        await setEnabled(false);
        expect(
          (
            await post('/api/v1/files/operations', {
              action: 'create-file',
              parentId: null,
              name: 'denied.md'
            })
          ).statusCode
        ).toBe(503);
        expect(
          (
            await post('/api/v1/files/operations', {
              action: 'copy',
              source: { kind: 'document', id },
              parentId: null
            })
          ).statusCode
        ).toBe(503);
        expect(
          (
            await post('/api/v1/files/operations', {
              action: 'create-folder',
              parentId: null,
              name: '目录'
            })
          ).statusCode
        ).toBe(200);
        await setEnabled(true);
        expect(
          (
            await post('/api/v1/files/operations', {
              action: 'copy',
              source: { kind: 'document', id },
              parentId: null
            })
          ).statusCode
        ).toBe(200);
        const owner = (await host.owners.current())!;
        const admission = host.runtime.context.personalLocalSessions.admission;
        const draft = await admission.createDraft(owner.tenantId, owner.userId, 60000, new Date());
        await setEnabled(false);
        const accepted = await admission.accept({
          tenantId: owner.tenantId,
          workspaceId: 'personal',
          actor: { type: 'human', id: owner.userId },
          submissionToken: draft.submissionToken,
          payloadDigest: 'plain-input',
          kind: 'queue',
          content: { text: '普通会话' },
          now: new Date()
        });
        expect(accepted.outcome).toBe('accepted');
        if (accepted.outcome !== 'accepted') throw new Error('session not accepted');
        await setEnabled(true);
        const change = async (patch: string) => {
          const published = await post(`/api/v1/sessions/${accepted.sessionId}/surfaces`, {
            rendererKey: 'genui.v1',
            components: [{ component: 'text', text: '文档更改' }],
            actions: [{ actionKey: 'session.document.change', label: '保存', ttlMs: 60000 }]
          });
          expect(published.statusCode, published.body).toBe(201);
          const surface = published.json().surface;
          const response = await post(`/api/v1/surfaces/${surface.surfaceId}/actions`, {
            actionToken: surface.actions[0].actionToken,
            actionKey: 'session.document.change',
            baseDataRevision: surface.dataRevision,
            params: { resourceId: `document:${id}`, baseVersionRef: 'v1', patch }
          });
          return response;
        };
        await setEnabled(false);
        const deniedChange = await change('不应保存');
        expect(deniedChange.statusCode, deniedChange.body).toBe(503);
        await setEnabled(true);
        expect((await invoke('inspect', { documentId: id })).json().version).toBe(1);
        const changed = await change('原 Session 动作保存');
        expect(changed.statusCode, changed.body).toBe(200);
        expect(changed.json()).toMatchObject({
          result: { outcome: 'accepted', inputRef: `document:${id}@v2` }
        });
        const saved = await invoke('inspect', { documentId: id });
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json().version).toBe(2);
        await setEnabled(false);
        await host.close();
        host = await startPersonalLocal(config, options);
        await expect
          .poll(async () => (await invoke('inspect', { documentId: id })).statusCode)
          .toBe(503);
        expect((await get(exportedText)).statusCode).toBe(503);
        await setEnabled(true);
        await expect
          .poll(async () => (await invoke('inspect', { documentId: id })).statusCode)
          .toBe(200);
        expect((await invoke('inspect', { documentId: id })).json()).toEqual(saved.json());
        const replayed = await invoke('create', { title: '原文档', format: 'text' });
        expect(replayed.statusCode, replayed.body).toBe(200);
        expect(replayed.json()).toEqual(created.json());
        expect((await invoke('inspect', { documentId: id })).json()).toEqual(saved.json());
        const recoveredText = await get(exportedText);
        expect(recoveredText.statusCode, recoveredText.body).toBe(200);
        expect(recoveredText.body).toContain('不可越权解析的正文');
      } else {
        const imported = await host.app.inject({
          method: 'POST',
          url: '/api/v1/artifacts',
          headers: {
            ...headers,
            'content-type': 'application/octet-stream',
            'x-artifact-name': 'mobile.txt'
          },
          payload: Buffer.from('移动端原文')
        });
        expect(imported.statusCode, imported.body).toBe(201);
        const opened = await invoke(
          'open',
          { attachmentId: imported.json().artifactId },
          'mobile-open'
        );
        expect(opened.statusCode, opened.body).toBe(200);
        const id = opened.json().documentId;
        const owner = (await host.owners.current())!,
          admission = host.runtime.context.personalLocalSessions.admission;
        const draft = await admission.createDraft(owner.tenantId, owner.userId, 60000, new Date());
        const accepted = await admission.accept({
          tenantId: owner.tenantId,
          workspaceId: 'personal',
          actor: { type: 'human', id: owner.userId },
          submissionToken: draft.submissionToken,
          payloadDigest: 'mobile-input',
          kind: 'queue',
          content: { text: '普通会话' },
          now: new Date()
        });
        if (accepted.outcome !== 'accepted') throw new Error('session not accepted');
        const published = await host.app.inject({
          method: 'POST',
          url: `/api/v1/sessions/${accepted.sessionId}/surfaces`,
          headers,
          payload: {
            rendererKey: 'genui.v1',
            components: [{ component: 'text', text: '文档更改' }],
            actions: [{ actionKey: 'session.document.change', label: '保存', ttlMs: 60000 }]
          }
        });
        expect(published.statusCode, published.body).toBe(201);
        const surface = published.json().surface;
        const changed = await host.app.inject({
          method: 'POST',
          url: `/api/v1/surfaces/${surface.surfaceId}/actions`,
          headers,
          payload: {
            actionToken: surface.actions[0].actionToken,
            actionKey: 'session.document.change',
            baseDataRevision: surface.dataRevision,
            params: { resourceId: `document:${id}`, baseVersionRef: 'v1', patch: '不应写入' }
          }
        });
        expect(changed.statusCode, changed.body).toBe(403);
        expect((await invoke('inspect', { documentId: id })).json().version).toBe(1);
      }
      const installationPath = `/api/v1/standard-plugins/installations/${item.installation.id}`;
      const ready = (await get(installationPath)).json();
      expect(ready.installation.observedState).toBe('active');
      expect(ready.installation.owner).toEqual({ kind: 'local-owner', id: boot.owner.ownerId });
      const resourceId = ready.control.acquisitions.find(
        (row: { componentId: string }) => row.componentId === 'host'
      ).resourceId;
      const control = (action: string, expectedControlVersion: number) =>
        host.app.inject({
          method: 'POST',
          url: `${installationPath}/${action}`,
          headers,
          payload: { expectedControlVersion }
        });
      const stopped = await control('disable', ready.installation.controlVersion);
      expect(stopped.statusCode, stopped.body).toBe(200);
      expect((await invoke('capabilities', {})).statusCode).toBe(503);
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await get(installationPath)).json().installation.desiredState).toBe('disabled');
      expect((await invoke('capabilities', {})).statusCode).toBe(503);
      expect((await control('enable', ready.installation.controlVersion)).statusCode).toBe(409);
      const enabled = await control('enable', stopped.json().controlVersion);
      expect(enabled.statusCode, enabled.body).toBe(200);
      expect(enabled.json().observedState).toBe('active');
      expect(
        (await get(installationPath))
          .json()
          .control.acquisitions.find(
            (row: { componentId: string; released: boolean }) =>
              row.componentId === 'host' && !row.released
          ).resourceId
      ).not.toBe(resourceId);
      expect((await invoke('capabilities', {})).statusCode).toBe(200);
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
