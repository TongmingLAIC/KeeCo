import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Runs a compiled candidate on the borrowed tab as the installed plugin would, and hands over
// before the first write: the request is prepared and never sent.
export async function rehearseWorkflow({ root, compiled, directory, page, input, assertCurrent }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = await mkdtemp(join(directory, 'run-'));
  const requests = [];
  const seen = (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()))
      requests.push({ method: request.method(), path: new URL(request.url()).pathname });
  };
  let workflow;
  try {
    await cp(join(compiled, 'runtime'), join(path, 'runtime'), { recursive: true });
    await mkdir(join(path, 'node_modules/ajv'), { recursive: true });
    await writeFile(
      join(path, 'node_modules/ajv/index.js'),
      'module.exports = require(' +
        JSON.stringify(createRequire(join(root, 'package.json')).resolve('ajv')) +
        ')'
    );
    const bundle = JSON.parse(await readFile(join(compiled, 'contracts/bundle.json'), 'utf8'));
    const { openWorkflow } = await import(pathToFileURL(join(path, 'runtime/driver.mjs')).href);
    page.on('request', seen);
    workflow = await openWorkflow(page, join(path, 'state'), bundle, assertCurrent);
    const state = await workflow.advance({ action: 'start', input, rehearse: true }, assertCurrent);
    const stopped = state.handoff?.node;
    return {
      status: 'rehearsed',
      steps: state.steps.map(({ id, tool, status }) => ({
        id,
        tool,
        status: id === stopped ? 'ready_to_write' : status
      })),
      outputs: state.outputs,
      ...(state.handoff?.missing.length ? { missing: state.handoff.missing } : {}),
      requests,
      next: {
        tool: 'klein.install',
        instruction: stopped
          ? '读取步骤已真实执行，「' +
            stopped +
            '」的页面已打开并填好，写入请求未发出，其后的步骤要到安装后的真实运行才会执行。结果符合用户需求就安装；不符合就改任务图或补证后重新编译、再演练。'
          : '所有步骤均为读取并已真实执行。结果符合用户需求就安装。'
      }
    };
  } catch (error) {
    return {
      status: 'failed',
      node: workflow?.node ?? null,
      error: error instanceof Error ? error.message : String(error),
      requests,
      next: {
        tool: 'klein.observe',
        instruction:
          '按错误定位到该步骤：重新采集它的页面证据或修正任务图与接口目录，再 klein.compile 并重新演练。不要安装未通过演练的产物。'
      }
    };
  } finally {
    page.off('request', seen);
    await workflow?.dispose();
    await rm(path, { recursive: true, force: true });
  }
}
