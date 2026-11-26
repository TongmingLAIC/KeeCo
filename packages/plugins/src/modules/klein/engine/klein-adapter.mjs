import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { analyzeProject, packageFiles } from '../compiler/compile-plugin.mjs';
import { reconcile } from '../compiler/completion.mjs';
import { sourceProject } from '../compiler/source-project.mjs';
import { compileWorkflow, upstreamModule, validateWorkflow } from '../compiler/workflow.mjs';
import { observeWorkflow } from './observe.mjs';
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
      if (toolName === 'klein.install') {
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
        const source = await host.call('projects.source', { projectId: receipt.projectId });
        if (receipt.id !== id || receipt.projectId !== source.projectId)
          throw Error('Compiled plugin receipt changed');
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
      if (toolName === 'klein.inspect') {
        const python = await compilerPython(configuration, signal);
        const extracted = await analyzeProject({
          source: source.root,
          compiler: join(root, 'compiler'),
          python,
          path: configuration.path,
          options: {
            sourceRoots: args.sourceRoots ?? ['.'],
            offset: args.offset,
            query: args.query,
            compiler: args.compiler
          },
          signal
        });
        // The runtime's own validator decides which of the compiler's results it can execute.
        const { validateRequest } = await upstreamModule(root, 'runtime/contract.mjs');
        return result(reconcile(extracted, validateRequest));
      }
      if (toolName === 'klein.validate')
        return result(await validateWorkflow({ source: source.root, root, args }));
      if (toolName !== 'klein.compile') throw Error('Unknown Klein operation');
      const profile = await sourceProject(source.root, args);
      const id = await host.call('ids.allocate', {});
      const output = join(evidenceDirectory, 'compiled', id);
      const compiled = await compileWorkflow({
        source: source.root,
        profile,
        root,
        output,
        attempt: { id, directory: join(evidenceDirectory, 'adaptation', id) },
        args,
        host,
        assertCurrent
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
        next: 'klein.install'
      });
    }
  };
}
