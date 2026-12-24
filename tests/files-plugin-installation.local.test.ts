import type { InjectOptions } from 'fastify';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { hostOperatingSystem } from '@keeco/plugins/composition';
import { setHostPluginEnabled, stopHostPlugin } from './helpers/host-plugin.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it.each(['desktop', 'mobile'] as const)(
  'keeps the %s catalog independent from the installation controlling native delivery',
  async (hostProfile) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-files-plugin-'));
    const localFiles = join(root, 'data', 'artifacts');
    const openRequests: { parts: string[]; reveal: boolean }[] = [];
    let finderFileId: string | undefined;
    const key = randomBytes(32);
    const start = () =>
      startPersonalLocal(
        configSchema.parse({
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'isolated_files'
          },
          personal: { dataRoot: join(root, 'data') },
          artifacts: { directory: join(root, 'attachments') },
          logging: { level: 'silent' }
        }),
        {
          hostProfile,
          admissionRuns: true,
          userTerminalHome: join(root, 'home'),
          hostKey: {
            id: 'isolated',
            state: async () => 'available',
            current: async () => ({ keyId: 'isolated', key }),
            historical: async () => null,
            async openManagedDocument(parts, reveal) {
              openRequests.push({ parts, reveal });
              return reveal ? 'revealed' : 'opened';
            },
            close: async () => {}
          }
        }
      );
    let host = await start();
    try {
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_files=${boot.token}`
      };
      const get = (url: string) => host.app.inject({ url, headers });
      const post = (url: string, payload: NonNullable<InjectOptions['payload']>) =>
        host.app.inject({ method: 'POST', url, headers, payload });
      const item = (await get('/api/v1/standard-plugins/installations'))
        .json()
        .find(
          (r: { revision: { packageKey: string } }) =>
            r.revision.packageKey === '@keeco/plugins/files'
        );
      expect(item).toBeUndefined();
      await expect.poll(async () => (await get('/api/v1/files')).statusCode).toBe(200);
      expect((await get('/api/v1/files')).json().access.manage).toBe(hostProfile === 'desktop');
      const created = await post('/api/v1/files/operations', {
        action: 'create-file',
        parentId: null,
        name: 'notes.md'
      });
      expect(created.statusCode, created.body).toBe(hostProfile === 'desktop' ? 200 : 403);
      if (hostProfile === 'desktop') {
        const id = created.json().id;
        expect(await readFile(join(localFiles, 'notes.md'), 'utf8')).toBe('\n');
        expect((await get(`/api/v1/files/entry?kind=document&id=${id}`)).json().preview).toBe('\n');
        const version = await get('/api/v1/files/version');
        expect(version.statusCode, version.body).toBe(200);
        const command = {
          commandId: 'stable-create',
          expectedVersion: version.json().version,
          operation: { action: 'create-file', parentId: null, name: 'stable.md' }
        };
        const first = await post('/api/v1/files/commands', command);
        expect(first.statusCode, first.body).toBe(200);
        expect((await post('/api/v1/files/commands', command)).json()).toEqual(first.json());
        expect((await get('/api/v1/files/commands/stable-create')).json()).toEqual(first.json());
        expect(
          (await post('/api/v1/files/commands', { ...command, commandId: 'stale-command' }))
            .statusCode
        ).toBe(409);
        expect((await get('/api/v1/files')).json().data).toHaveLength(2);
        const operate = async (operation: Record<string, unknown>) => {
          const response = await post('/api/v1/files/operations', operation);
          expect(response.statusCode, response.body).toBe(200);
          return response.json();
        };
        const parent = await operate({ action: 'create-folder', parentId: null, name: 'Research' });
        const child = await operate({
          action: 'create-folder',
          parentId: parent.id,
          name: 'Drafts'
        });
        const source = { kind: 'document', id };
        await operate({ action: 'rename', source, name: 'outline.md' });
        await operate({ action: 'move', source, parentId: child.id });
        const copy = await operate({ action: 'copy', source, parentId: parent.id });
        expect(copy.id).not.toBe(id);
        const nested = (await get('/api/v1/files?parentId=' + child.id)).json();
        expect(nested.data).toEqual([expect.objectContaining({ id, name: 'outline.md' })]);
        expect((await get('/api/v1/files/entry?kind=document&id=' + copy.id)).json().preview).toBe(
          '\n'
        );
        const nativePath = ['Research', 'Drafts', 'outline.md'];
        const originalPath = join(localFiles, ...nativePath);
        expect(await readFile(originalPath, 'utf8')).toBe('\n');
        await expect(readFile(join(localFiles, 'notes.md'))).rejects.toMatchObject({
          code: 'ENOENT'
        });
        const opened = await post('/api/v1/files/open-native', { id, reveal: true });
        expect(opened.statusCode, opened.body).toBe(200);
        expect(openRequests).toEqual([{ parts: nativePath, reveal: true }]);
        const stopped = await stopHostPlugin(
          host,
          hostOperatingSystem(process.platform) + '-files'
        );
        expect((await get('/api/v1/files')).json().nativeDelivery.actions).toEqual([]);
        expect((await post('/api/v1/files/open-native', { id, reveal: true })).statusCode).toBe(
          503
        );
        expect(openRequests).toHaveLength(1);
        await setHostPluginEnabled(host, stopped.id, true);
        await writeFile(originalPath, '从本机编辑器保存。\n');
        const edited = await get('/api/v1/files/entry?kind=document&id=' + id);
        expect(edited.statusCode, edited.body).toBe(200);
        expect(edited.json().preview).toBe('从本机编辑器保存。\n');
        expect((await get('/api/v1/files/entry?kind=document&id=' + id)).json().version).toBe(2);

        const exported = await host.app.inject({
          method: 'POST',
          url: '/api/v1/plugins/deployment:keeco.office.office/tools/export',
          headers: { ...headers, 'idempotency-key': 'native-export' },
          payload: { input: { documentId: id, targetVersion: 2 } }
        });
        expect(exported.statusCode, exported.body).toBe(200);
        const attachment = { kind: 'attachment', id: exported.json().attachmentId };
        const entry = await get(`/api/v1/files/entry?kind=attachment&id=${attachment.id}`);
        expect(entry.statusCode, entry.body).toBe(200);
        const { name } = entry.json();
        const attachmentPath = join(localFiles, name);
        expect(await readFile(attachmentPath, 'utf8')).toBe('从本机编辑器保存。\n');
        await writeFile(attachmentPath, '编辑导出文件。\n');
        await operate({ action: 'move', source: attachment, parentId: child.id });
        await expect(readFile(attachmentPath)).rejects.toMatchObject({ code: 'ENOENT' });

        const draftPath = join(localFiles, 'Research', 'Drafts');
        const originalDirectory = await stat(draftPath);
        await writeFile(join(draftPath, 'finder.txt'), '从 Finder 放入');
        await mkdir(join(localFiles, 'Occupied'));
        const folderSource = { kind: 'folder', id: parent.id };
        const collision = await post('/api/v1/files/operations', {
          action: 'rename',
          source: folderSource,
          name: 'Occupied'
        });
        expect(collision.statusCode, collision.body).toBe(409);
        await operate({ action: 'rename', source: folderSource, name: 'Projects' });
        const movedDraft = join(localFiles, 'Projects', 'Drafts');
        expect((await stat(movedDraft)).ino).toBe(originalDirectory.ino);
        expect(await readFile(join(movedDraft, 'finder.txt'), 'utf8')).toBe('从 Finder 放入');
        expect(await readFile(join(movedDraft, name), 'utf8')).toBe('编辑导出文件。\n');
        await expect(stat(draftPath)).rejects.toMatchObject({ code: 'ENOENT' });
        const nativeAttachment = await post('/api/v1/files/open-native', {
          ...attachment,
          reveal: false
        });
        expect(nativeAttachment.statusCode, nativeAttachment.body).toBe(200);
        expect(openRequests.at(-1)).toEqual({ parts: ['Projects', 'Drafts', name], reveal: false });
        const nativeFolder = await post('/api/v1/files/open-native', {
          ...folderSource,
          reveal: true
        });
        expect(nativeFolder.statusCode, nativeFolder.body).toBe(200);
        expect(openRequests.at(-1)).toEqual({ parts: ['Projects'], reveal: true });
        const renamedExport = 'terminal-export' + name.slice(name.lastIndexOf('.'));
        await rename(join(movedDraft, name), join(movedDraft, renamedExport));
        await expect
          .poll(
            async () =>
              (await get('/api/v1/files/entry?kind=attachment&id=' + attachment.id)).json().name,
            { timeout: 6000 }
          )
          .toBe(renamedExport);
        expect((await get('/api/v1/files/local-content?id=' + attachment.id)).body).toBe(
          '编辑导出文件。\n'
        );
        finderFileId = (await get('/api/v1/files?parentId=' + child.id))
          .json()
          .data.find((file: { name: string }) => file.name === 'finder.txt')?.id;
        expect(finderFileId).toBeTruthy();

        const diskFolder = join(localFiles, 'From Finder');
        await mkdir(diskFolder);
        await writeFile(join(diskFolder, 'native.txt'), 'disk-only');
        const outside = join(root, 'outside.txt');
        await writeFile(outside, 'outside the artifact root');
        if (process.platform !== 'win32') await symlink(outside, join(diskFolder, 'link.txt'));
        await writeFile(join(diskFolder, '.DS_Store'), 'Finder metadata');
        const sqlite = new DatabaseSync(join(root, 'data', 'keeco.sqlite3'), { readOnly: true });
        try {
          await expect
            .poll(
              () =>
                sqlite
                  .prepare('SELECT path FROM file_disk_entries')
                  .all()
                  .map((row) => row.path),
              { timeout: 6000 }
            )
            .toContain('From Finder/native.txt');
        } finally {
          sqlite.close();
        }
        const finderFolder = (await get('/api/v1/files'))
          .json()
          .data.find((item: { name: string }) => item.name === 'From Finder');
        expect(finderFolder).toMatchObject({ kind: 'folder' });
        const diskEntries = (await get('/api/v1/files?parentId=' + finderFolder.id)).json().data;
        expect(diskEntries).toEqual([
          expect.objectContaining({ name: 'native.txt', localFile: true, localOnly: true })
        ]);
        const diskFile = { kind: 'attachment', id: diskEntries[0].id };
        expect((await get('/api/v1/files/local-content?id=' + diskFile.id)).body).toBe('disk-only');

        const terminalFolder = join(localFiles, 'From Terminal');
        await rename(diskFolder, terminalFolder);
        await rename(join(terminalFolder, 'native.txt'), join(movedDraft, 'terminal.txt'));
        await expect
          .poll(
            async () =>
              (await get('/api/v1/files?parentId=' + finderFolder.id)).json().ancestors?.at(-1)
                ?.name,
            { timeout: 6000 }
          )
          .toBe('From Terminal');
        await expect
          .poll(
            async () =>
              (await get('/api/v1/files/entry?kind=attachment&id=' + diskFile.id)).json().name,
            { timeout: 6000 }
          )
          .toBe('terminal.txt');
        expect((await get('/api/v1/files?parentId=' + child.id)).json().data).toContainEqual(
          expect.objectContaining(diskFile)
        );
        const copied = await operate({
          action: 'copy',
          source: diskFile,
          parentId: finderFolder.id
        });
        expect(await readFile(join(terminalFolder, 'terminal.txt'), 'utf8')).toBe('disk-only');
        await operate({ action: 'rename', source: diskFile, name: 'renamed.txt' });
        expect(await readFile(join(movedDraft, 'renamed.txt'), 'utf8')).toBe('disk-only');
        await rm(terminalFolder, { recursive: true });
        await expect
          .poll(async () => (await get('/api/v1/files?parentId=' + finderFolder.id)).statusCode, {
            timeout: 6000
          })
          .toBe(404);
        expect((await get('/api/v1/files/local-content?id=' + copied.id)).statusCode).toBe(404);
        await rm(join(movedDraft, 'renamed.txt'));
        await expect
          .poll(
            async () =>
              (await get('/api/v1/files/entry?kind=attachment&id=' + diskFile.id)).statusCode,
            { timeout: 6000 }
          )
          .toBe(404);

        const renamedDocument = join(movedDraft, 'terminal-notes.md');
        await rename(join(movedDraft, 'outline.md'), renamedDocument);
        await expect
          .poll(async () => (await get('/api/v1/files/entry?kind=document&id=' + id)).json().name, {
            timeout: 6000
          })
          .toBe('terminal-notes.md');
        await rm(renamedDocument);
        await expect
          .poll(async () => (await get('/api/v1/files/entry?kind=document&id=' + id)).statusCode, {
            timeout: 6000
          })
          .toBe(404);
        const historical = await host.app.inject({
          method: 'POST',
          url: '/api/v1/plugins/deployment:keeco.office.office/tools/inspect',
          headers,
          payload: { input: { documentId: id } }
        });
        expect(historical.statusCode, historical.body).toBe(200);
        await expect(stat(renamedDocument)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      const imported = await host.app.inject({
        method: 'POST',
        url: '/api/v1/artifacts',
        headers: {
          ...headers,
          'content-type': 'application/octet-stream',
          'x-artifact-name': 'known.txt'
        },
        payload: Buffer.from('known private bytes')
      });
      expect(imported.statusCode, imported.body).toBe(201);
      const knownId = imported.json().artifactId;
      const original = '/api/v1/artifacts/' + knownId + '/content';
      expect((await get(original)).body).toBe('known private bytes');
      if (hostProfile === 'desktop') {
        const owner = (await get('/api/v1/me')).json().ownerId;
        const scope = { kind: 'personal', id: owner };
        const preview = () =>
          post('/api/v1/memory/recall-preview', { query: 'reading', scopes: [scope] });
        const writeMemory = async (enabled: boolean, revision: number) => {
          const saved = await post('/api/v1/memory/document', {
            scope,
            commandId: 'memory-' + revision,
            expectedRevision: revision,
            memory: { text: 'Private reading preference' },
            enabled,
            private: true
          });
          expect(saved.statusCode, saved.body).toBe(200);
          return saved.json().revision as number;
        };
        const active = await writeMemory(true, 0);
        expect((await preview()).body).toContain('Private reading preference');
        const disabled = await writeMemory(false, active);
        expect((await preview()).body).not.toContain('Private reading preference');
        await host.close();
        await rename(
          join(localFiles, 'Projects', 'Drafts', 'finder.txt'),
          join(localFiles, 'offline.txt')
        );
        host = await start();
        await expect
          .poll(
            async () =>
              (await get('/api/v1/files/entry?kind=attachment&id=' + finderFileId)).json().name,
            { timeout: 6000 }
          )
          .toBe('offline.txt');
        expect((await get(original)).statusCode).toBe(200);
        const recalled = await preview();
        expect(recalled.statusCode, recalled.body).toBe(200);
        expect(recalled.body).not.toContain('Private reading preference');
        expect((await get(original)).body).toBe('known private bytes');
        await writeMemory(true, disabled);
        expect((await preview()).body).toContain('Private reading preference');
      }
      await host.close();
      host = await start();
      expect((await get('/api/v1/files')).statusCode).toBe(200);
      expect((await get(original)).body).toBe('known private bytes');
      expect(
        (await host.app.inject({ url: '/api/v1/files', headers: { host: '127.0.0.1' } })).statusCode
      ).toBe(401);
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120000
);
