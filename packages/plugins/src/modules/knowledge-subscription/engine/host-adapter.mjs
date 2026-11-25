// Trusted operator-installed adapter. It borrows only the per-call host ports;
// provider endpoints, cookies, tokens and user data directories never enter Python.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const digest = (data) => createHash('sha256').update(data).digest('hex');
const errorCode = (error) => {
  if (!(error instanceof Error)) return 'unknown';
  const code = error.message.split(':', 1)[0];
  return /^(?:knowledge|app_host)_[a-z0-9_]+$/.test(code) ? code : error.name;
};
async function runWorker({
  configuration,
  moduleName,
  workspace,
  host,
  signal,
  artifacts,
  initial
}) {
  const { python, crawlerRoot: upstream, bundledInterpreter: portable } = configuration;
  return await new Promise((resolve, reject) => {
    const program = portable ? process.execPath : python;
    const parameters = portable
      ? [join(root, 'engine/portable-worker.mjs'), portable, moduleName]
      : ['-m', moduleName];
    const child = spawn(program, parameters, {
      cwd: workspace,
      env: {
        PATH: dirname(program) + ':/usr/bin:/bin',
        HOME: workspace,
        ...(!portable ? { PYTHONPATH: upstream + ':' + join(root, 'python') } : {}),
        PYTHONNOUSERSITE: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONUNBUFFERED: '1',
        LANG: 'en_US.UTF-8'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let final,
      failed = false,
      processing = false,
      sequence = 0,
      buffered = 0;
    const abort = () => {
      failed = true;
      child.kill('SIGKILL');
      reject(Error('knowledge_call_cancelled'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const fail = (error) => {
      if (!failed) {
        failed = true;
        child.kill('SIGKILL');
        reject(error);
      }
    };
    child.once('error', fail);
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      buffered += chunk.length;
      if (buffered > 128000) fail(Error('knowledge_worker_stderr_limit'));
    });
    // Bound a line before readline accumulates an unbounded frame.
    let lineBytes = 0;
    child.stdout.on('data', (chunk) => {
      for (const byte of chunk) {
        lineBytes = byte === 10 ? 0 : lineBytes + 1;
        if (lineBytes > 6000000) {
          fail(Error('knowledge_worker_frame_limit'));
          break;
        }
      }
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', async (line) => {
      if (failed) return;
      try {
        if (processing || final) throw Error('knowledge_worker_protocol');
        const message = JSON.parse(line);
        if (message.error)
          throw Error('knowledge_worker_failed: ' + String(message.error).slice(0, 240));
        if (message.result) {
          final = message.result;
          return;
        }
        if (message.id !== ++sequence || typeof message.operation !== 'string')
          throw Error('knowledge_worker_protocol');
        processing = true;
        try {
          // The host port checks current authority and owns the original
          // dispatch's commit fences for every operation.
          const value = await host.call(message.operation, message.arguments);
          if (artifacts && message.operation === 'artifacts.write' && value?.id)
            artifacts.push({ id: value.id, name: message.arguments.name });
          child.stdin.write(JSON.stringify({ id: message.id, value }) + '\n');
        } catch (error) {
          // Bounded public code only. Source HTML and provider diagnostics stay in host logs.
          child.stdin.write(
            JSON.stringify({
              id: message.id,
              error:
                error instanceof Error && /^app_host_[a-z_]+$/.test(error.message)
                  ? error.message
                  : 'host_operation_failed'
            }) + '\n'
          );
        } finally {
          processing = false;
        }
      } catch (error) {
        fail(error);
      }
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      lines.close();
      if (!failed) {
        if (code === 0 && final) resolve(final);
        else reject(Error('knowledge_worker_incomplete'));
      }
    });
    child.stdin.write(JSON.stringify(initial) + '\n');
  });
}

export async function previewKnowledgeSource({ listing, interpreter, host, signal }) {
  const workspace = await mkdtemp(join(tmpdir(), 'keeco-knowledge-preview-'));
  try {
    return await runWorker({
      configuration: { bundledInterpreter: interpreter },
      moduleName: 'knowledge_subscription.source_worker',
      workspace,
      host,
      signal,
      initial: { preview: listing }
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export async function createPluginEngine({ configuration }) {
  const python = configuration.python,
    upstream = configuration.crawlerRoot;
  const portable = configuration.bundledInterpreter;
  const lock = JSON.parse(await readFile(join(root, 'upstream.lock.json'), 'utf8'));
  async function verify() {
    if (!portable && (!isAbsolute(python ?? '') || !isAbsolute(upstream ?? '')))
      throw Error('knowledge_paths_required');
    if (portable) return; // The host verifies the entire shipped snapshot before each call.
    const { stdout: revision } = await exec('/usr/bin/git', ['-C', upstream, 'rev-parse', 'HEAD']);
    const { stdout: status } = await exec('/usr/bin/git', [
      '-C',
      upstream,
      'status',
      '--porcelain',
      '--untracked-files=all'
    ]);
    if (revision.trim() !== lock.crawler.commit || status.trim())
      throw Error('knowledge_upstream_changed');
    // The video pipeline renders through the host's FFmpeg capability; no
    // Python renderer checkout is involved anymore.
    for (const [name, expected] of [
      ['worker', configuration.workerSha256],
      ['adapter', configuration.adapterSha256],
      ['source_worker', configuration.sourceWorkerSha256]
    ]) {
      if (
        digest(await readFile(join(root, 'python/knowledge_subscription', name + '.py'))) !==
        expected
      )
        throw Error('knowledge_adapter_changed');
    }
    if (
      configuration.sourcesPath &&
      digest(await readFile(configuration.sourcesPath)) !== configuration.sourcesSha256
    )
      throw Error('knowledge_sources_changed');
  }
  const failures = new Map();
  return {
    async call({ host, toolName, arguments: args, signal: callerSignal, assertCurrent, runId }) {
      if (!host) throw Error('knowledge_host_required');
      if (
        toolName === 'knowledge.plans.list' ||
        toolName === 'knowledge.plans.save' ||
        toolName === 'knowledge.sources.preview' ||
        toolName === 'knowledge.sources.add' ||
        toolName === 'knowledge.speech.get' ||
        toolName === 'knowledge.speech.save'
      ) {
        await assertCurrent();
        callerSignal.throwIfAborted();
        return { structuredContent: await host.call(toolName, {}) };
      }
      if (!['knowledge.brief', 'knowledge.video'].includes(toolName))
        throw Error('knowledge_host_required');
      await verify();
      await assertCurrent();
      callerSignal.throwIfAborted();
      if (toolName === 'knowledge.video') {
        const key = runId + ':video';
        if (failures.get(key)?.expires > Date.now()) return failures.get(key).result;
        try {
          if (!configuration.ffmpeg) throw Error('knowledge_video_host_unavailable');
          const { generateVideo } = await import('./video.mjs');
          return await generateVideo({ host, configuration, signal: callerSignal, assertCurrent });
        } catch (error) {
          if (callerSignal.aborted) throw error;
          await assertCurrent();
          const code = errorCode(error);
          // Trusted host errors may attach concrete next-step guidance; that
          // wins over the generic per-code fallbacks below.
          const attached =
            error instanceof Error && typeof error.userGuidance === 'string'
              ? error.userGuidance
              : undefined;
          const guidance =
            attached ??
            (code === 'knowledge_video_host_unavailable' ||
            code === 'app_host_video_unavailable' ||
            code === 'host_video_paths_invalid'
              ? '本机未配置 FFmpeg，无法生成视频。请管理员在宿主配置中提供 ffmpeg 与 ffprobe 的绝对路径后重试。'
              : code === 'app_host_speech_unavailable' || code === 'app_host_speech_route_changed'
                ? '视频配音尚未配置或所选语音模型不可用。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域选择语音模型和音色后重试。'
                : code.startsWith('app_host_speech_upstream_')
                  ? '语音供应商拒绝了这次配音。请到「能力 → 插件 → 知识订阅」的“视频配音”里换成该模型支持的音色后再试。本机 FFmpeg 已配置，不是这次失败的原因。'
                  : code === 'app_host_brief_context_missing' ||
                      code === 'knowledge_video_script_invalid'
                    ? '当前对话还没有可用的图文简报。请先生成一份简报，再说“把这份简报做成视频”。'
                    : '本次视频未完成。请检查本机 FFmpeg 与配音配置，或稍后重试。本轮不自动重试。');
          const result = {
            isError: true,
            content: [
              {
                type: 'text',
                text: guidance
              }
            ],
            // The host only forwards structuredContent to the model. The reason
            // must live here, or the reply collapses to the opaque status code.
            structuredContent: {
              status: 'incomplete',
              code: 'knowledge_video_incomplete',
              message: guidance
            }
          };
          if (failures.size >= 128) failures.delete(failures.keys().next().value);
          failures.set(key, { expires: Date.now() + 600000, result });
          await host.call('progress.report', {
            stage: 'failed',
            message: guidance
          });
          // Preserve bounded diagnostics in the trusted host log, not user-visible provider output.
          console.error('knowledge video failed:', errorCode(error));
          return result;
        }
      }
      for (const [key, value] of failures) if (value.expires < Date.now()) failures.delete(key);
      if (failures.has(runId)) return failures.get(runId).result;
      const signal = globalThis.AbortSignal.any([
        callerSignal,
        globalThis.AbortSignal.timeout(240000)
      ]);
      const artifacts = [];
      const workspace = await mkdtemp(join(tmpdir(), 'keeco-knowledge-worker-'));
      try {
        const result = await runWorker({
          configuration,
          workspace,
          host,
          signal,
          artifacts,
          moduleName: args.customSources?.length
            ? 'knowledge_subscription.source_worker'
            : 'knowledge_subscription.worker',
          initial: {
            arguments: args,
            ...(configuration.defaultSources
              ? { defaultSources: JSON.parse(configuration.defaultSources) }
              : {}),
            ...(!portable && configuration.sourcesPath
              ? { sourcesPath: configuration.sourcesPath }
              : {})
          }
        });
        await assertCurrent();
        const download = (artifact) =>
          '/api/v1/agent-attachments/download?attachmentId=' + encodeURIComponent(artifact.id);
        result.downloads = {
          brief: download(result.markdown),
          evidence: download(result.evidence)
        };
        await host.call('progress.report', {
          stage: 'deliver',
          message: '简报、配图和来源证据已保存，正在返回对话。'
        });
        await host.call('artifacts.deliver', {
          artifactId: result.markdown.id,
          evidenceId: result.evidence.id,
          title: '知识订阅 · 图文简报',
          partial: false
        });
        const delivery =
          result.content +
          '\n\n[下载图文简报](' +
          result.downloads.brief +
          ') · [查看来源证据](' +
          result.downloads.evidence +
          ')';
        return {
          content: [{ type: 'text', text: delivery }],
          structuredContent: result,
          isError: false
        };
      } catch (error) {
        if (callerSignal.aborted) throw error;
        console.error('knowledge brief failed:', errorCode(error));
        await assertCurrent();
        const code = signal.aborted ? 'knowledge_deadline' : 'knowledge_incomplete';
        const reason = signal.aborted
          ? '本次处理已达到四分钟上限。'
          : '本次未能完成有可靠来源的图文简报，请检查来源可访问性或宿主模型状态。';
        const downloads = artifacts
          .filter((a) => a.name.endsWith('.md') || a.name.endsWith('.json'))
          .map(
            (a) =>
              `[${a.name}](/api/v1/agent-attachments/download?attachmentId=${encodeURIComponent(a.id)})`
          )
          .join(' · ');
        const message =
          reason +
          (downloads ? '\n已保存的部分结果：' + downloads : '\n未生成可交付简报。') +
          '\n本轮不再自动重试；请向用户说明结果。';
        const partial = artifacts.find((a) => a.name === 'brief.partial.md');
        if (partial)
          await host.call('artifacts.deliver', {
            artifactId: partial.id,
            title: '知识订阅 · 部分结果',
            partial: true
          });
        await host.call('progress.report', { stage: 'failed', message: reason });
        const result = {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: { status: 'incomplete', code, partialArtifacts: artifacts }
        };
        if (failures.size >= 128) failures.delete(failures.keys().next().value);
        failures.set(runId, { expires: Date.now() + 600000, result });
        return result;
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  };
}
