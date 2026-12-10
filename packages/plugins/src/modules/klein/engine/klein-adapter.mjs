import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { interfaceOrigins, readAnalysis, recordAnalysis } from '../compiler/analysis.mjs';
import { analyzeProject, packageFiles } from '../compiler/compile-plugin.mjs';
import { reconcile } from '../compiler/completion.mjs';
import { createWorkflowDraft, draftTargets } from '../compiler/draft.mjs';
import { frontendRoots } from '../compiler/source-project.mjs';
import { compileWorkflow, upstreamModule, validateWorkflow } from '../compiler/workflow.mjs';
import { observeWorkflow } from './observe.mjs';
import { rehearseWorkflow } from './rehearse.mjs';
import { compilerPython, ensureToolchain, lock } from './toolchain.mjs';

export async function createPluginEngine({ configuration, evidenceDirectory }) {
  const result = (value) => ({
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value
  });
  return {
    async call({ host, page, toolName, arguments: args, signal, assertCurrent }) {
      await assertCurrent();
      if (toolName === 'klein.observe') {
        const root = await ensureToolchain(configuration, signal);
        return result(await observeWorkflow(root, page, args, assertCurrent));
      }
      if (toolName === 'klein.install' || toolName === 'klein.rehearse') {
        if (
          !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
            args.compiledPluginId
          )
        )
          throw Error('Invalid Klein receipt');
        const id = args.compiledPluginId;
        const receipt = JSON.parse(
          await readFile(join(evidenceDirectory, 'receipts', id + '.json'), 'utf8')
        );
        if (receipt.id !== id) throw Error('Compiled plugin receipt changed');
        // A tab call carries no host capabilities: the receipt of this deployment's own
        // compile names the candidate, and it runs only on the tab the session selected.
        if (toolName === 'klein.rehearse')
          return result(
            await rehearseWorkflow({
              root: await ensureToolchain(configuration, signal),
              compiled: join(evidenceDirectory, 'compiled', id),
              directory: join(evidenceDirectory, 'rehearsals'),
              page,
              input: args.input,
              assertCurrent
            })
          );
        const source = await host.call('projects.source', { projectId: receipt.projectId });
        if (receipt.projectId !== source.projectId) throw Error('Compiled plugin receipt changed');
        const upload = { files: await packageFiles(join(evidenceDirectory, 'compiled', id)) };
        return result(
          await host.call('plugins.install', {
            package: upload,
            compiledPluginId: id,
            projectId: receipt.projectId,
            resourceId: args.resourceId,
            expectedArtifactDigest: receipt.artifactDigest
          })
        );
      }
      const source = await host.call('projects.source', { projectId: args.projectId });
      if (toolName === 'klein.inspect' && !args.discover)
        return result({
          projectId: source.projectId,
          status: 'source_accessible',
          upstream: lock.repository,
          commit: lock.commit
        });
      const root = await ensureToolchain(configuration, signal);
      if (toolName === 'klein.inspect' || toolName === 'klein.draft') {
        const sourceRoots = args.sourceRoots ?? (await frontendRoots(source.root));
        const options = {
          sourceRoots,
          compiler: args.compiler,
          ...(toolName === 'klein.draft'
            ? { targets: draftTargets(args.task), query: { limit: 48 } }
            : { offset: args.offset, query: args.query })
        };
        const python = await compilerPython(configuration, signal);
        const extracted = await analyzeProject({
          source: source.root,
          compiler: join(root, 'compiler'),
          python,
          path: configuration.path,
          options,
          signal
        });
        // The runtime's own validator decides which of the compiler's results it can execute.
        const { validateRequest } = await upstreamModule(root, 'runtime/contract.mjs');
        const analysis = reconcile(extracted, validateRequest);
        await recordAnalysis(evidenceDirectory, source.projectId, analysis, args.requestBasePath);
        if (toolName === 'klein.inspect')
          return result({
            ...analysis,
            sourceRoots,
            next: {
              tool: 'klein.draft',
              instruction:
                '先把业务步骤交给 klein.draft 产出可校验草稿，再补证。分析不完整时省略未确认的 operation，保留节点与缺口，不猜接口地址，也不以连续读源码代替草稿。'
            }
          });
        return result({
          ...(await createWorkflowDraft({
            root,
            extracted: analysis,
            task: args.task,
            requestBasePath: args.requestBasePath
          })),
          sourceRoots
        });
      }
      // The static analysis comes first: what it could not reach is then written by the author.
      const analyzed = await readAnalysis(evidenceDirectory, source.projectId);
      if (!analyzed)
        return result({
          status: 'analysis_required',
          next: {
            tool: 'klein.draft',
            instruction: '先用 klein.draft 对前端源码做静态分析并起草，再校验或编译。'
          }
        });
      if (toolName === 'klein.validate')
        return result(await validateWorkflow({ source: source.root, root, args }));
      if (toolName !== 'klein.compile') throw Error('Unknown Klein operation');
      const id = await host.call('ids.allocate', {});
      const output = join(evidenceDirectory, 'compiled', id);
      const compiled = await compileWorkflow({
        source: source.root,
        root,
        output,
        attempt: { id, directory: join(evidenceDirectory, 'adaptation', id) },
        args,
        host,
        assertCurrent,
        origins: (workflow, catalog, identityTool) =>
          interfaceOrigins(analyzed, workflow, catalog, identityTool)
      });
      if (compiled.status) return result(compiled);
      await mkdir(join(evidenceDirectory, 'receipts'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(evidenceDirectory, 'receipts', id + '.json'),
        JSON.stringify({
          id,
          projectId: source.projectId,
          artifactDigest: compiled.artifactDigest
        }),
        { flag: 'wx', mode: 0o600 }
      );
      return result({
        ...compiled,
        compiledPluginId: id,
        pluginDirectory: output,
        tools: ['run_workflow'],
        next: 'klein.rehearse'
      });
    }
  };
}
