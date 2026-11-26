import { ensureToolchain } from '../toolchain.mjs';
import { redactMaterial } from './material.mjs';
import { Buffer } from 'node:buffer';
import { probeDatabase } from './database.mjs';
import { mkdir, readFile, writeFile, stat, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { loadUpstream } from './upstream.mjs';
import { openState, inside, inventory, digest } from './state.mjs';
import { argumentsFor } from './tools.mjs';
import { capture } from './capture.mjs';
import {
  prepareContext,
  collectContext,
  importDatabase,
  prepareSemantic,
  collectSemantic,
  prepareSkills,
  collectSkills
} from './pipeline.mjs';
import { exportSkill } from './export.mjs';

const preparers = {
  'appweave.database.probe': ['database', probeDatabase],
  'appweave.context.prepare': ['context', prepareContext],
  'appweave.database.import': ['database', importDatabase],
  'appweave.semantic.prepare': ['semantic', prepareSemantic],
  'appweave.skills.prepare': ['skills', prepareSkills]
};
export async function createPluginEngine({ configuration, evidenceDirectory }) {
  let upstream;
  const store = await openState(evidenceDirectory);
  let queue = Promise.resolve();
  async function execute(call) {
    const { toolName: name, assertCurrent, signal } = call;
    const args = argumentsFor(name, call.arguments);
    const check = async () => {
      signal.throwIfAborted();
      await assertCurrent();
    };
    await check();
    if (
      typeof call.invocationId !== 'string' ||
      !call.invocationId ||
      call.invocationId.length > 1024
    )
      throw Error('appweave_invocation_required');
    if (!upstream && name !== 'appweave.tasks.list')
      upstream = await loadUpstream(await ensureToolchain(configuration, signal));
    let value;
    let stopped = false;
    if (name === 'appweave.setup') value = { ready: true, upstreamCommit: upstream.commit };
    else if (name === 'appweave.capture' || preparers[name]) {
      const [kind, prepare] = preparers[name] ?? ['capture', null];
      const sources =
        args.evidenceIds ?? [args.contextId, args.databaseId, args.semanticId].filter(Boolean);
      const task = store.create(
        kind,
        JSON.stringify([call.runId ?? null, call.invocationId]),
        sources
      );
      if (!task.created || task.state !== 'preparing') value = task;
      else {
        try {
          await mkdir(store.directory(task.id), { recursive: true, mode: 0o700 });
          const detail = prepare
            ? await prepare(upstream, store, task, args, call, configuration)
            : await capture(upstream, join(store.directory(task.id), 'evidence'), args, call);
          if (detail?.stoppedEarly) {
            // A recording the user stopped is complete with what it recorded. The stopped call
            // still fails for the host, so the result is read back through tasks.list.
            stopped = true;
            value = store.update(task.id, 'done', detail);
          } else {
            await check();
            value = store.update(
              task.id,
              ['capture', 'database'].includes(kind) ? 'done' : 'waiting_agent',
              detail
            );
          }
        } catch (error) {
          store.update(task.id, 'failed', { code: 'appweave_prepare_failed' });
          throw error;
        }
      }
    } else if (name === 'appweave.tasks.list') value = store.list();
    else {
      const task = store.get(args.taskId);
      const directory = store.directory(task.id);
      if (name === 'appweave.task.inspect') value = { ...task, files: await inventory(directory) };
      else if (name === 'appweave.task.read' || name === 'appweave.evidence.read') {
        const evidence = name === 'appweave.evidence.read';
        if (
          evidence
            ? task.kind !== 'capture' ||
              task.state !== 'done' ||
              !args.path.startsWith('evidence/') ||
              !/\.jsonl?$/.test(args.path)
            : task.kind === 'capture' || !task.detail.taskRoot
        ) {
          await check();
          const result = {
            code: 'appweave_material_scope_denied',
            state: 'rejected',
            taskId: task.id,
            message:
              'evidence.read 只读取已完成 capture 任务中 evidence/ 下的 JSON/JSONL；其他任务材料使用 task.read。请从 task.inspect 返回的路径选择支持的文件。'
          };
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: { result }
          };
        }
        const file = await inside(directory, args.path);
        if ((await stat(file)).size > 4 * 1024 * 1024) throw Error('appweave_material_size_limit');
        const text = await readFile(file, 'utf8');
        const safe = await redactMaterial(upstream, text, args.path, evidence);
        const offset = args.offset ?? 0;
        value = {
          path: args.path,
          digest: digest(text),
          sourceTrust: 'external',
          content: safe.slice(offset, offset + 32000),
          nextOffset: offset + 32000 < safe.length ? offset + 32000 : null
        };
      } else if (name === 'appweave.task.write') {
        if (task.state !== 'waiting_agent') throw Error('appweave_task_not_writable');
        if (task.detail.upstreamId) {
          const { readTxManifest } = await upstream.module(
            'build-orchestrator/apps/server/src/layer-tx.ts'
          );
          const committed = readTxManifest(
            join(directory, 'workspace'),
            task.kind === 'skills' ? '05-skills' : '04-semantic-model',
            task.detail.upstreamId
          );
          if (committed?.status === 'done')
            throw Error('appweave_upstream_published_resume_collect');
        }
        const root = task.detail.taskRoot;
        const relative = args.path.startsWith(root + '/') ? args.path.slice(root.length + 1) : '';
        const allowed =
          task.kind === 'context'
            ? /^\d{3,}_[^/]+\/output\/concepts\.json$/.test(relative)
            : task.kind === 'semantic'
              ? /^(entity-to-table|table-to-entity|reconcile)\/\d{3,}_[^/]+\/result\.json$/.test(
                  relative
                )
              : task.kind === 'skills'
                ? /^output\/(coverage\.json|[a-z][a-z0-9-]*\/(skill\.json|SKILL\.md|(?:src|scripts|runtime|references|assets)\/.+\.(?:ts|js|mjs|json|md)))$/.test(
                    relative
                  )
                : false;
        if (!allowed) throw Error('appweave_result_scope_denied');
        if (task.kind === 'context')
          await inside(directory, `${root}/${relative.split('/')[0]}/inputs/page.json`);
        if (task.kind === 'semantic') {
          const phase = relative.split('/')[0];
          const round = ['entity-to-table', 'table-to-entity', 'reconcile'].indexOf(phase) + 1;
          if ((task.detail.collectedRounds ?? []).includes(round))
            throw Error('appweave_round_already_collected');
          await inside(
            directory,
            `${root}/${relative.split('/').slice(0, 2).join('/')}/input.json`
          );
        }
        const file = await inside(directory, args.path, { writing: true });
        let previous = null;
        try {
          previous = digest(await readFile(file));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (previous !== args.expectedDigest) throw Error('appweave_result_revision_conflict');
        if (args.path.endsWith('.json')) JSON.parse(args.content);
        await check();
        await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
        if (previous) {
          const history = join(directory, 'history', previous);
          await mkdir(join(directory, 'history'), { recursive: true, mode: 0o700 });
          await writeFile(history, await readFile(file), { mode: 0o600 });
        }
        const temp = `${file}.tmp`;
        await writeFile(temp, args.content, { mode: 0o600 });
        await rename(temp, file);
        value = { path: args.path, digest: digest(args.content) };
      } else if (name === 'appweave.task.collect') {
        if (task.state !== 'waiting_agent') throw Error('appweave_task_not_collectable');
        try {
          let detail;
          if (task.kind === 'context') detail = await collectContext(upstream, store, task);
          else if (task.kind === 'semantic') {
            if (!args.round) throw Error('appweave_round_required');
            detail = await collectSemantic(upstream, store, task, args.round);
          } else if (task.kind === 'skills') detail = await collectSkills(upstream, store, task);
          else throw Error('appweave_task_not_collectable');
          await check();
          value = store.update(
            task.id,
            task.kind === 'semantic' && args.round !== 3 ? 'waiting_agent' : 'done',
            detail
          );
        } catch (error) {
          await check();
          const message = await redactMaterial(
            upstream,
            JSON.stringify({
              code: 'appweave_validation_failed',
              taskId: task.id,
              state: 'waiting_agent',
              reason: error.message,
              issues: error.issues ?? error.details,
              validator: typeof error.stdout === 'string' ? error.stdout.slice(0, 8000) : undefined
            }),
            'validation.json',
            true
          );
          // Validation ran successfully; its negative business outcome must
          // remain readable through the application execution receipt. MCP
          // transport errors are intentionally collapsed by that boundary.
          return {
            content: [{ type: 'text', text: message }],
            structuredContent: { result: JSON.parse(message) }
          };
        }
      } else if (name === 'appweave.task.cancel') {
        if (task.state !== 'waiting_agent') throw Error('appweave_task_not_cancellable');
        if (task.detail.upstreamId) {
          const { releaseTx } = await upstream.module(
            'build-orchestrator/apps/server/src/layer-tx.ts'
          );
          releaseTx(
            join(directory, 'workspace'),
            task.kind === 'skills' ? '05-skills' : '04-semantic-model',
            task.detail.upstreamId
          );
        }
        value = store.update(task.id, 'cancelled', task.detail);
      } else if (name === 'appweave.skills.export' || name === 'appweave.skills.install') {
        const exported = await exportSkill(store, task, args.skillId, upstream);
        if (!call.host) throw Error('appweave_artifact_host_required');
        if (name === 'appweave.skills.install') {
          if (!exported.executable)
            throw Error('appweave_runtime_adaptation_required: ' + exported.runtimeLimitation);
          value = await call.host.call('plugins.install', {
            package: exported.package,
            expectedArtifactDigest: exported.artifactDigest
          });
          await check();
          return {
            content: [{ type: 'text', text: JSON.stringify(value) }],
            structuredContent: { result: value }
          };
        }
        const body = Buffer.from(JSON.stringify(exported.package)).toString('base64');
        const artifact = await call.host.call('artifacts.write', {
          name: `${args.skillId}.plugin-package.json`,
          mime: 'application/json',
          body
        });
        value = { ...exported, package: undefined, artifact };
      } else throw Error('appweave_unknown_tool');
    }
    if (!stopped) await check();
    return {
      content: [{ type: 'text', text: JSON.stringify(value) }],
      structuredContent: { result: value }
    };
  }
  return {
    call(input) {
      const result = queue.then(() => execute(input));
      queue = result.catch(() => {});
      return result;
    },
    async dispose() {
      await queue;
      store.close();
    }
  };
}
