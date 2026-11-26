import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodePluginFiles } from '@keeco/plugins/composition/plugin-upload';

interface TaskStore {
  create(kind: string, invocationId: string): { id: string };
  directory(id: string): string;
  update(id: string, state: string, detail: unknown): unknown;
  get(id: string): { id: string };
  close(): void;
}

// A test starts from an already collected skill on disk. No upstream generator or model is mocked.
async function withCollectedSkill<T>(
  evidenceDirectory: string,
  origin: string,
  work: (store: TaskStore, task: { id: string }, skillId: string) => Promise<T>
): Promise<T> {
  await mkdir(evidenceDirectory, { recursive: true });
  // exportSkill copies the upstream license next to the skill; the fixture tree stands in for it.
  await writeFile(join(evidenceDirectory, 'LICENSE'), 'Isolated test source.');
  const { openState } = (await import(
    new URL('../../packages/plugins/src/modules/appweave/engine/state.mjs', import.meta.url).href
  )) as { openState(root: string): Promise<TaskStore> };
  const store = await openState(evidenceDirectory);
  try {
    const task = store.create('skills', 'sample-site-task');
    const skillId = 'sample-site';
    const source = join(store.directory(task.id), 'workspace/outputs/05-skills', skillId);
    await mkdir(join(source, 'src'), { recursive: true });
    await writeFile(
      join(source, 'skill.json'),
      JSON.stringify({
        id: skillId,
        version: '1.0.0',
        site: { name: 'Sample site', baseUrl: origin },
        operations: [{ id: 'query', effect: 'read', inputSchema: { type: 'object' } }]
      })
    );
    await writeFile(join(source, 'SKILL.md'), 'Read sample site.');
    await writeFile(
      join(source, 'src/index.ts'),
      `export const operations = {query: async (_, ctx) => ({
      runId:ctx.runId,operationId:'query',status:'success',complete:true,data: await (await fetch(ctx.site.baseUrl + '/info')).json()
    })};`
    );
    store.update(task.id, 'done', { skills: [skillId], summary: 'Sample collected output.' });
    return await work(store, store.get(task.id), skillId);
  } finally {
    store.close();
  }
}

/** Leaves a collected skills task that appweave.skills.install can hand to the host. */
export function stageCollectedSkill(evidenceDirectory: string, origin: string) {
  return withCollectedSkill(evidenceDirectory, origin, async (_store, task, skillId) => ({
    taskId: task.id,
    skillId
  }));
}

/** The same skill after the producer's export, as the plugin platform receives its files. */
export function collectedSkillFiles(evidenceDirectory: string, origin: string) {
  return withCollectedSkill(evidenceDirectory, origin, async (store, task, skillId) => {
    const { exportSkill } = (await import(
      new URL('../../packages/plugins/src/modules/appweave/engine/export.mjs', import.meta.url).href
    )) as {
      exportSkill(
        store: TaskStore,
        task: { id: string },
        skillId: string,
        upstream: { root: string; commit: string }
      ): Promise<{ package: { files: Parameters<typeof decodePluginFiles>[0] } }>;
    };
    const exported = await exportSkill(store, task, skillId, {
      root: evidenceDirectory,
      commit: 'isolated-fixture'
    });
    return decodePluginFiles(exported.package.files);
  });
}
