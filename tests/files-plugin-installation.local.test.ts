import type { InjectOptions } from 'fastify';
import { randomBytes } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { FileSelections } from '../apps/desktop/src/file-selections.js';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import {
  desktopOriginalChunkBytes,
  desktopOriginalFileSchema
} from '@keeco/contracts/desktop-host';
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
    const external = join(await realpath(root), 'original.txt');
    const selections = new FileSelections();
    const prompts: string[] = [];
    const select = async (path: string) => {
      const info = await stat(path, { bigint: true });
      const { token } = await selections.authorize(
        {
          path,
          name: basename(path),
          size: Number(info.size),
          lastModified: Number(info.mtimeMs)
        },
        {
          active: () => true,
          privateRoots: [],
          dataRoot: join(await realpath(root), 'data'),
          confirm: async (file) => {
            prompts.push(file);
            return file === external;
          }
        }
      );
      return { originalToken: token, mediaType: 'text/plain' };
    };
    const scopedToken = 'fsel_' + 'b'.repeat(32);
    const scopedBytes = Buffer.alloc(desktopOriginalChunkBytes + 3, 65);
    const offsets: number[] = [];
    let revoked = false;

    const start = () =>
      startPersonalLocal(
        configSchema.parse({
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'isolated_files'
          },
          personal: { dataRoot: join(root, 'data'), workspaceRoot: join(root, 'workspaces') },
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
            async readOriginalChunk(file, offset) {
              if (revoked || file.scopedGrant !== 'YWJj') throw new Error('no_access');
              offsets.push(offset);
              return scopedBytes.subarray(offset, offset + desktopOriginalChunkBytes);
            },
            chooseProjectDirectory: async () => null,
            confirmOriginalFile: async (token) => selections.confirmOriginalFile(token, () => true),
            async resolveOriginalFile(token) {
              if (token === scopedToken)
                return {
                  path: join(root, 'scoped.txt'),
                  name: 'scoped.txt',
                  scopedGrant: 'YWJj',
                  original: {
                    dev: '1',
                    ino: '2',
                    mtimeNs: '1',
                    ctimeNs: '1',
                    size: String(scopedBytes.length)
                  }
                };
              const result = desktopOriginalFileSchema.safeParse(selections.resolve(token));
              return result.success ? result.data : null;
            },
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
        await writeFile(originalPath + '.new', '从本机编辑器保存。\n');
        await rename(originalPath + '.new', originalPath);
        await expect
          .poll(
            async () => (await get('/api/v1/files/entry?kind=document&id=' + id)).json().preview,
            { timeout: 6000 }
          )
          .toBe('从本机编辑器保存。\n');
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
        const localReference = '/api/v1/files/local-reference';
        const reference = await post(localReference, { id: attachment.id });
        expect(reference.statusCode, reference.body).toBe(200);
        expect(reference.json()).toEqual({
          id: expect.any(String),
          name,
          mediaType: entry.json().mediaType,
          sizeBytes: Buffer.byteLength('编辑导出文件。\n')
        });
        expect(reference.json().id).not.toBe(attachment.id);
        const download = '/api/self/v1/agent-attachments/download?attachmentId=';
        expect((await get(download + attachment.id)).body).toBe('从本机编辑器保存。\n');
        await writeFile(attachmentPath + '.new', '同长内容变更。\n');
        await rename(attachmentPath + '.new', attachmentPath);
        expect((await get(download + reference.json().id)).body).toBe('同长内容变更。\n');
        await writeFile(attachmentPath, '编辑导出文件。\n');
        expect(
          (await post(localReference, { id: attachment.id, path: attachmentPath })).statusCode
        ).toBe(400);
        const exportedFile = (await stat(attachmentPath)).ino;
        await operate({ action: 'move', source: attachment, parentId: child.id });
        await expect(readFile(attachmentPath)).rejects.toMatchObject({ code: 'ENOENT' });

        const draftPath = join(localFiles, 'Research', 'Drafts');
        const originalDirectory = await stat(draftPath);
        expect((await stat(join(draftPath, name))).ino).toBe(exportedFile);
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
        const copiedExport = await operate({ action: 'copy', source: attachment, parentId: null });
        expect((await get('/api/v1/files/local-content?id=' + copiedExport.id)).body).toBe(
          '编辑导出文件。\n'
        );
        const copiedEntry = (
          await get('/api/v1/files/entry?kind=attachment&id=' + copiedExport.id)
        ).json();
        expect(copiedEntry).toMatchObject({ localOnly: true, preview: '编辑导出文件。\n' });
        expect((await post(localReference, { id: copiedExport.id })).statusCode).toBe(404);
        expect((await get(download + reference.json().id)).body).toBe('编辑导出文件。\n');
        await operate({ action: 'delete', source: { kind: 'attachment', id: copiedExport.id } });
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

        const diskPath = join(diskFolder, 'native.txt');
        const textEntry = () => get('/api/v1/files/entry?kind=attachment&id=' + diskFile.id);
        const initial = (await textEntry()).json();
        expect(initial.preview).toBe('disk-only');
        const save = (expectedDigest: string, text: string) =>
          post('/api/v1/files/local-content', { id: diskFile.id, expectedDigest, text });
        const updated = await save(initial.localDigest, '原地编辑');
        expect(updated.statusCode, updated.body).toBe(200);
        expect(await readFile(diskPath, 'utf8')).toBe('原地编辑');
        expect((await textEntry()).json()).toMatchObject({
          id: diskFile.id,
          preview: '原地编辑',
          localDigest: updated.json().localDigest
        });
        const search = await post('/api/v1/search/query', { query: '原地编辑', category: 'files' });
        expect(search.json().items).toContainEqual(
          expect.objectContaining({ title: 'native.txt', excerpt: '原地编辑' })
        );
        await chmod(diskPath, 0o444);
        try {
          expect((await textEntry()).json().localDigest).toBeUndefined();
          expect((await save(updated.json().localDigest, '只读')).statusCode).toBe(403);
        } finally {
          await chmod(diskPath, 0o644);
        }
        await writeFile(diskPath, 'disk-only');
        expect((await save(updated.json().localDigest, '覆盖外部编辑')).statusCode).toBe(409);
        expect(await readFile(diskPath, 'utf8')).toBe('disk-only');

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
        await writeFile(external, 'selected from desktop');
        const endpoint = '/api/self/v1/agent-attachments';
        const selection = await select(external);
        const project = await post('/api/v1/projects', {
          name: '原件项目',
          commandKey: 'file-original-project'
        });
        expect(project.statusCode, project.body).toBe(200);
        const local = join(project.json().project.localFolder.path, 'original.txt');
        await writeFile(local, 'already authorized');
        const inProject = await post(endpoint, await select(local));
        expect(inProject.statusCode, inProject.body).toBe(201);
        expect(inProject.json().preview).toBe('already authorized');
        expect(prompts).toEqual([]);
        const projectUrl = endpoint + '/download?attachmentId=' + inProject.json().id;
        await writeFile(local + '.tmp', 'saved via rename');
        await rename(local + '.tmp', local);
        expect((await get(projectUrl)).body).toBe('saved via rename');
        const scoped = await post(endpoint, { ...selection, originalToken: scopedToken });
        expect(scoped.statusCode, scoped.body).toBe(201);
        expect(scoped.body).not.toContain('YWJj');
        expect(offsets).toEqual([0, desktopOriginalChunkBytes]);
        const scopedUrl = endpoint + '/download?attachmentId=' + scoped.json().id;
        expect((await post(endpoint, { ...selection, path: external })).statusCode).toBe(400);
        const linked = await post(endpoint, selection);
        expect(linked.statusCode, linked.body).toBe(201);
        expect(linked.body).not.toContain(external);
        expect(prompts).toEqual([external]);
        expect(linked.json().preview).toBe('selected from desktop');
        expect((await post(endpoint, selection)).statusCode).toBe(403);
        const url = endpoint + '/download?attachmentId=' + linked.json().id;
        expect((await get(url)).body).toBe('selected from desktop');
        await expect(stat(join(localFiles, 'original.txt'))).rejects.toMatchObject({
          code: 'ENOENT'
        });
        const receipts = new DatabaseSync(join(root, 'data', 'keeco.sqlite3'), { readOnly: true });
        try {
          const row = receipts
            .prepare('SELECT blob_key FROM artifacts WHERE id=?')
            .get(linked.json().id);
          expect(row?.blob_key).toMatch(/^originals\//);
          expect(row?.blob_key).not.toContain(external);
        } finally {
          receipts.close();
        }
        await host.close();
        await rename(
          join(localFiles, 'Projects', 'Drafts', 'finder.txt'),
          join(localFiles, 'offline.txt')
        );
        host = await start();
        expect((await get(scopedUrl)).rawPayload.equals(scopedBytes)).toBe(true);
        revoked = true;
        expect((await get(scopedUrl)).statusCode).toBe(409);
        expect((await get(url)).body).toBe('selected from desktop');
        await writeFile(external, 'changed outside KeeCo');
        const changed = await get(url);
        expect(changed.statusCode, changed.body).toBe(200);
        expect(changed.body).toBe('changed outside KeeCo');
        await writeFile(external + '.tmp', 'new version after atomic save');
        await rename(external + '.tmp', external);
        const detail = await get(endpoint + '/detail?attachmentId=' + linked.json().id);
        expect(detail.json()).toMatchObject({
          originalFile: true,
          preview: 'new version after atomic save',
          sizeBytes: 29
        });
        expect(detail.json().contentDigest).not.toBe(linked.json().contentDigest);
        const reused = await post(endpoint, await select(external));
        expect(reused.statusCode, reused.body).toBe(201);
        expect(reused.json().preview).toBe('new version after atomic save');
        expect((await get(projectUrl)).body).toBe('saved via rename');
        expect(prompts).toEqual([external]);
        const sibling = join(await realpath(root), 'other.txt');
        await writeFile(sibling, 'private sibling');
        expect((await post(endpoint, await select(sibling))).statusCode).toBe(403);
        expect(prompts).toEqual([external, sibling]);
        const revoke = (id: string) =>
          host.app.inject({
            method: 'DELETE',
            headers,
            url: '/api/v1/artifacts/' + id + '?unreferencedOriginal=1'
          });
        expect((await revoke(knownId)).statusCode).toBe(404);
        const removed = await revoke(linked.json().id);
        expect(removed.statusCode, removed.body).toBe(200);
        expect(removed.json()).toEqual({ artifactId: linked.json().id, status: 'deleted' });
        expect((await get(url)).statusCode).toBe(404);
        expect(await readFile(external, 'utf8')).toBe('new version after atomic save');
        if (process.platform !== 'win32') {
          await rename(external, external + '.old');
          await symlink(sibling, external);
          const linkedAway = await get(endpoint + '/download?attachmentId=' + reused.json().id);
          expect(linkedAway.statusCode).toBe(409);
          expect(linkedAway.body).not.toContain('private sibling');
        }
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
