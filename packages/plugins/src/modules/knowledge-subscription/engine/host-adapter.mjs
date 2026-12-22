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
import { deliveredSummary, refusedImageHostsNotice } from './refused-image-hosts.mjs';
import { clipProgressText } from './progress-text.mjs';
import { boundedWorkerError } from './worker-error.mjs';
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const digest = (data) => createHash('sha256').update(data).digest('hex');
const errorCode = (error) => {
  if (!(error instanceof Error)) return 'unknown';
  const code = error.message.split(':', 1)[0];
  // `knowledge_` is this adapter's own vocabulary, `app_host_` the capability
  // port's and `host_video_` the trusted renderer's. All three are classified
  // codes; anything else is not a code and must not be echoed to the person.
  return /^(?:knowledge|app_host|host_video)_[a-z0-9_]+$/.test(code) ? code : error.name;
};
/**
 * Operator diagnostics a trusted host port attached to an error (see
 * `SpeechDiagnostic` in the host). The video path hands the host's own Error
 * object to this adapter, so the fields arrive intact. Only known diagnostic
 * keys are read and only bounded primitives are kept: the narration text and
 * the credential never travel on this object, and an unexpected property
 * cannot carry them into the log.
 */
const diagnosticKeys = [
  'url',
  'model',
  'voice',
  'inputChars',
  'status',
  'reason',
  'upstreamMessage',
  'segmentIndex',
  'segmentCount'
];
const videoFailureDetail = (error) => {
  const detail = error instanceof Error ? error.speechDiagnostic : undefined;
  if (!detail || typeof detail !== 'object') return undefined;
  const kept = {};
  for (const key of diagnosticKeys) {
    const value = detail[key];
    if (typeof value === 'number' && Number.isFinite(value)) kept[key] = value;
    else if (typeof value === 'string' && value.length <= 300) kept[key] = value;
  }
  return Object.keys(kept).length ? kept : undefined;
};
/**
 * User-facing next step for a failed video. Each message names the action
 * that can actually fix its failure class, so a transport problem never tells
 * the user to change the voice, and a refused voice never tells them to
 * check FFmpeg. The matching host codes are defined in `apps/api/src/gateway-tts.ts`
 * and `application-host-speech.ts`.
 */
export function videoFailureGuidance(code) {
  const speechPage = '请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域';
  if (
    code === 'knowledge_video_host_unavailable' ||
    code === 'app_host_video_unavailable' ||
    code === 'host_video_paths_invalid'
  )
    return [
      '本机当前没有可用的 FFmpeg，无法生成视频。按下面两步配置后即可使用。',
      '**第一步：安装 FFmpeg**\nffmpeg 和 ffprobe 在同一个安装包里。',
      '**Windows**\n1. 到 https://www.gyan.dev/ffmpeg/builds/ 下载 release full 版本的压缩包。\n2. 解压到 C:\\ffmpeg，确认能看到 C:\\ffmpeg\\bin\\ffmpeg.exe。\n3. 把 C:\\ffmpeg\\bin 加入用户 Path：按 Win 键搜索“编辑系统环境变量”，打开“环境变量”，在用户变量的 Path 里新建一项，填入 C:\\ffmpeg\\bin，确定保存。\n加 PATH 只是为了能在终端里直接使用 ffmpeg 命令，插件配置本身不依赖它。',
      '**macOS**\n打开终端执行 brew install ffmpeg。没有 Homebrew 时，先按 https://brew.sh 的说明安装 Homebrew。',
      '**Linux**\nDebian 或 Ubuntu 执行 sudo apt install ffmpeg。\nFedora 执行 sudo dnf install ffmpeg。\nArch 执行 sudo pacman -S ffmpeg。',
      '**第二步：填写路径**\n到「能力 → 插件 → 知识订阅」页面的“本机运行配置”，把 ffmpeg 与 ffprobe 两项都填成可执行文件的绝对路径。两项必须成对填写，且文件必须真实存在。保存即生效，无需重启。',
      '**怎么查路径 · Windows**\n加 PATH 后要重开窗口。打开新的 cmd 或 PowerShell，执行 where ffmpeg 和 where ffprobe，输出的第一行就是完整路径。如果提示找不到，就到解压目录的 bin 文件夹里手动填写，例如 C:\\ffmpeg\\bin\\ffmpeg.exe 和 C:\\ffmpeg\\bin\\ffprobe.exe。',
      '**怎么查路径 · macOS 或 Linux**\n在终端执行 which ffmpeg 和 which ffprobe，把查到的路径填入。',
      '配置完成后，再说一次“把这份简报做成视频”即可。'
    ].join('\n\n');
  if (code === 'app_host_speech_unavailable' || code === 'app_host_speech_route_changed')
    return `视频配音尚未配置或所选语音模型不可用。${speechPage}选择语音模型和音色后重试。`;
  if (code === 'app_host_speech_unverified')
    return `当前的语音模型和音色还没有验证，所以还不能用来生成视频。${speechPage}点击“验证配音”：它会用当前模型和音色合成一小段测试语音，通过后再说一次“把这份简报做成视频”即可。验证会产生少量用量。`;
  if (code === 'app_host_speech_budget_exhausted')
    return '本次口播文本超出了单次配音的长度上限。请先生成一份更短的简报，再做视频。';
  if (
    code === 'app_host_speech_upstream_rejected_400' ||
    code === 'app_host_speech_upstream_rejected_422'
  )
    return `语音供应商不接受当前配音参数（模型或音色）。${speechPage}换成该模型支持的音色后再试。本机 FFmpeg 已配置，不是这次失败的原因。`;
  if (
    code === 'app_host_speech_upstream_rejected_401' ||
    code === 'app_host_speech_upstream_rejected_403'
  )
    return '语音供应商拒绝了身份验证。请到「能力 → 模型」检查该语音模型所属供应商的密钥和授权状态后再试。';
  if (code === 'app_host_speech_upstream_rejected_404')
    return '语音供应商找不到所选的配音模型或接口地址。请到「能力 → 模型」检查该语音模型的接口地址和模型名后再试。';
  if (code.startsWith('app_host_speech_upstream_rejected_'))
    return '语音供应商暂时无法完成这次配音（服务端错误或限流）。请稍后重试；如果持续出现，请到「能力 → 模型」检查该语音模型所属供应商的状态。';
  if (code === 'app_host_speech_upstream_unreachable')
    return '无法连接到语音供应商，请求没有送达。请检查本机网络或代理是否能访问该供应商的接口地址后重试。这与音色设置无关，本机 FFmpeg 已配置，不是这次失败的原因。';
  if (code === 'app_host_speech_upstream_interrupted')
    return '语音供应商返回的音频在传输中途断开了。请稍后重试；如果持续出现，请检查本机网络或代理的稳定性。这与音色设置无关。';
  if (code === 'app_host_speech_upstream_invalid' || code === 'app_host_speech_duration_invalid')
    return '语音供应商返回的音频无法使用（内容为空或时长异常）。请稍后重试；如果持续出现，请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域换一个音色后再试。';
  if (code === 'app_host_speech_size_limit')
    return '这次配音的总时长超出了单次视频的上限。请先生成一份更短的简报，再做视频。';
  if (code === 'app_host_speech_endpoint_invalid')
    return '所选语音模型的接口地址不是有效的 HTTPS 地址。请到「能力 → 模型」检查该供应商的接口地址后再试。';
  if (code === 'app_host_brief_context_missing')
    return '当前对话还没有可用的图文简报。请先生成一份简报，再说“把这份简报做成视频”。';
  if (code === 'knowledge_video_no_images' || code === 'host_video_image_count_invalid')
    return (
      '本次视频未完成：这份简报里没有可用的配图，而视频画面是由配图组成的。' +
      '常见原因是简报的配图都在尚未放行的域名上，所以没有被下载。' +
      '本机 FFmpeg 与配音配置都是正常的，不需要改动。' +
      '可以在「能力 → 插件 → 知识订阅」页面的“本机运行配置”里放行相应的配图域名后，重新生成一份带配图的简报，再制作视频。'
    );
  if (code === 'app_host_brief_images_missing')
    return (
      '本次视频未完成：这份简报里没有可用的配图，而视频画面是由配图组成的。' +
      '这份简报连可重试的配图地址也没有留下，所以无法在制作视频时补下载。' +
      '常见原因是文章本身没有配图，或配图所在域名当时未放行。' +
      '本机 FFmpeg 与配音配置都是正常的，不需要改动。' +
      '如果相应域名已放行，重新生成一份简报后再制作视频即可。'
    );
  if (code === 'host_video_image_invalid' || code === 'knowledge_video_image_invalid')
    return '本次视频未完成：简报里有一张配图无法读取。请重新生成一份简报后再制作视频。本机 FFmpeg 与配音配置都是正常的。';
  if (code === 'host_video_duration_invalid' || code === 'knowledge_video_output_invalid')
    return '本次视频未完成：渲染出的视频时长或格式不正常。请重新生成一份简报后再试；如果持续出现，请检查本机 FFmpeg 是否为完整版本。配音配置不需要改动。';
  if (code === 'app_host_video_budget_exhausted')
    return '本次视频未完成：渲染次数超出上限。本轮不自动重试，请稍后再试。';
  if (code === 'host_video_render_failed')
    return (
      '本次视频未完成：FFmpeg 渲染画面时出错。请确认 FFmpeg 为 release full 或 essentials 完整版本' +
      '（标题卡需要它自带的 drawtext），并稍后重试。配音配置不需要改动。'
    );
  if (code === 'host_video_cancelled') return '本次视频已被取消，没有生成成片。';
  if (code === 'host_video_paths_invalid')
    return '本次视频未完成：FFmpeg 或 FFprobe 的路径不是有效的绝对路径。请到「能力 → 插件 → 知识订阅」页面的“本机运行配置”里检查这两项后重试。';
  if (code === 'host_video_codec_invalid')
    return '本次视频未完成：本机 FFmpeg 不支持所需的视频编码。请安装完整版本的 FFmpeg（Windows 为 release full 或 essentials 版本）后重试。配音配置不需要改动。';
  return '本次视频未完成。请检查本机 FFmpeg 与配音配置，或稍后重试。本轮不自动重试。';
}
/** "2026-11-25 科技趣闻简报：AI 手搓 MV、…" is a date, a name and a deck; any other title stays whole. */
/** A real civil date. `Date.UTC` rolls 2026-02-31 into March, which must not become the edition date. */
function editionDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}
/** "2026-11-25 科技趣闻日报：AI 手搓 MV、…" is a date, a name and a deck; any other title stays whole. */
function editionTitle(title) {
  const match = /^(\d{4}-\d{2}-\d{2})\s*(.+?)\s*[：:]\s*(.+)$/.exec(title);
  return match && editionDate(match[1])
    ? { date: match[1], name: match[2], deck: match[3] }
    : { name: title };
}

/** Only a layout the host draws counts as chosen; anything else is left to the content. */
const chosenLayout = (value) => (value === 'paper' || value === 'cards' ? value : undefined);
/** Cards suit a batch of short stories a person scans; fewer or longer stories read as a paper. */
const CARD_STORIES = 4;
const CARD_RUNES = 300;
function suggestedLayout(items) {
  if (items.length < CARD_STORIES) return 'paper';
  const lengths = items.map((item) => [...item.body].length).sort((a, b) => a - b);
  return lengths[Math.floor(lengths.length / 2)] <= CARD_RUNES ? 'cards' : 'paper';
}

/**
 * The crawler's report as the host's delivery document: stories, and the originals each cites.
 * `chosen` is the layout the agent asked for on the person's behalf; otherwise the content decides.
 */
export function briefDocument(brief, chosen) {
  const report = brief.report;
  const articles = Array.isArray(brief.articles) ? brief.articles : [];
  if (!report || !Array.isArray(report.items) || !report.items.length) return undefined;
  const clean = (value) => (typeof value === 'string' ? value.trim() : '');
  const clip = (value, max) => {
    const text = clean(value);
    if (max <= 0 || text.length <= max) return max <= 0 ? '' : text;
    // A cut between an emoji's pair is stored on the brief as U+FFFD.
    let end = max;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    return text.slice(0, end);
  };
  const publicUrl = (value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password
        ? url.href
        : '';
    } catch {
      return '';
    }
  };
  const byId = new Map();
  const sources = [];
  for (const article of articles) {
    const id = clip(article.id, 40);
    const url = publicUrl(article.url);
    if (!id || !url || byId.has(id)) continue;
    const source = { id, url };
    const publisher = clip(article.source, 120);
    const title = clip(article.title, 500);
    const publishedAt = clip(article.published_at, 40);
    if (publisher) source.publisher = publisher;
    if (title) source.title = title;
    if (publishedAt) source.publishedAt = publishedAt;
    byId.set(id, source);
    sources.push(source);
  }
  const cited = (entry) =>
    [...new Set((Array.isArray(entry.sources) ? entry.sources : []).map(clean))].filter((id) =>
      byId.has(id)
    );
  const picture = (ids) =>
    articles
      .filter((article) => ids.includes(article.id))
      .flatMap((article) => (Array.isArray(article.images) ? article.images : []))
      .find((image) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          image?.artifact_id
        )
      );
  const items = [];
  for (const entry of report.items) {
    const body = clean(entry.text);
    // A story the document cannot carry whole stays in the Markdown copy alone.
    if (!body || body.length > 20000) return undefined;
    const ids = cited(entry).slice(0, 30);
    const item = { headline: clip(entry.title, 500), body, sources: ids };
    const image = picture(ids);
    if (image) item.image = { artifactId: image.artifact_id };
    if (image && clip(image.credit, 200)) item.image.credit = clip(image.credit, 200);
    items.push(item);
  }
  if (!items.length || items.some((item) => !item.headline)) return undefined;
  const { date, name, deck } = editionTitle(clip(report.title, 300));
  return {
    kind: 'brief',
    layout: chosenLayout(chosen) ?? suggestedLayout(items),
    title: name,
    ...(deck ? { deck: clip(deck, 600) } : {}),
    ...(date ? { date } : {}),
    items: items.slice(0, 40),
    sources: sources.slice(0, 60)
  };
}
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
          throw Error('knowledge_worker_failed: ' + boundedWorkerError(message.error));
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

/**
 * Deliver the brief to the conversation. The Markdown copy stays the downloadable original;
 * the document is what the conversation lays out. A presentation the host refuses must not
 * cost the brief: it is then delivered again as the copy and its pictures alone.
 */
export async function deliverBrief(host, result, chosen) {
  const document = briefDocument(result, chosen);
  const pictures = (document?.items ?? []).flatMap((item) =>
    item.image ? [{ artifactId: item.image.artifactId }] : []
  );
  const plain = {
    artifactId: result.markdown.id,
    evidenceId: result.evidence.id,
    title: '知识订阅 · 图文简报',
    partial: false,
    ...(pictures.length ? { attachments: pictures } : {})
  };
  if (!document) return host.call('artifacts.deliver', plain);
  try {
    await host.call('artifacts.deliver', { ...plain, document });
  } catch (error) {
    // Only a refused presentation falls back; authority and cancellation still propagate.
    if (error?.message !== 'app_host_delivery_invalid') throw error;
    return host.call('artifacts.deliver', plain);
  }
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
        toolName === 'knowledge.plans.remove' ||
        toolName === 'knowledge.sources.preview' ||
        toolName === 'knowledge.sources.add' ||
        toolName === 'knowledge.sources.update' ||
        toolName === 'knowledge.sources.remove' ||
        toolName === 'knowledge.speech.get' ||
        toolName === 'knowledge.speech.save' ||
        toolName === 'knowledge.speech.verify' ||
        toolName === 'knowledge.speech.voice.remove' ||
        toolName === 'knowledge.config.get' ||
        toolName === 'knowledge.config.save'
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
          // Ask the host whether video is possible right now. The host re-reads
          // the plugin page settings and checks the files on every call, so a
          // path cleared on the page or deleted afterwards stops the video
          // here, before any narration is synthesized. It also checks the
          // narration voice here, so an unproven voice stops the video before
          // its script is drafted. A host that cannot answer is treated the
          // same as "no": the stale snapshot is never trusted to start a render.
          const answer = await host.call('video.availability', {}).then(
            (value) => value,
            () => undefined
          );
          if (answer?.available !== true) {
            // The host names the real reason when it is not the FFmpeg paths.
            if (typeof answer?.code === 'string' && typeof answer?.message === 'string')
              throw Object.assign(Error(answer.code), { userGuidance: answer.message });
            throw Error('knowledge_video_host_unavailable');
          }
          const { generateVideo } = await import('./video.mjs');
          return await generateVideo({
            host,
            configuration,
            // The canvas the host decided from the plan's own setting; the
            // tool's schema admits no argument, so this is never the model's.
            orientation: args.orientation === 'portrait' ? 'portrait' : 'landscape',
            signal: callerSignal,
            assertCurrent
          });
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
          const guidance = attached ?? videoFailureGuidance(code);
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
          // Progress text is capped at 240 characters. The full guidance stays
          // on structuredContent, which is what the assistant actually reads;
          // a rejected progress note must not replace that guidance.
          const progressText = clipProgressText(guidance);
          await host
            .call('progress.report', { stage: 'failed', message: progressText })
            .catch(() => {});
          // Preserve bounded diagnostics in the trusted host log, not user-visible provider output.
          // The host port has already logged its own classified detail for the
          // failing operation; this line ties it to the video run and stage.
          console.error(
            'knowledge video failed:',
            JSON.stringify({
              code,
              tool: toolName,
              ...((detail) => (detail ? { detail } : {}))(videoFailureDetail(error))
            })
          );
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
        // The agent's layout choice, when the person expressed one; otherwise the content decides.
        await deliverBrief(host, result, args.layout);
        // The brief itself — text, pictures and sources — is already laid out in
        // the conversation by the delivery above. The host forwards only
        // structuredContent to the assistant, so this is what it reads: a summary
        // of what was delivered and how to close the turn, never the body itself.
        // A model handed the full article and image links repeats them above the
        // card. The articles and report stay in the evidence artifact.
        const itemCount = Array.isArray(result.report?.items) ? result.report.items.length : 0;
        const sources = [
          ...new Set(
            (Array.isArray(result.articles) ? result.articles : [])
              .map((a) => a?.source)
              .filter(Boolean)
          )
        ];
        return {
          content: [{ type: 'text', text: '知识订阅 · 图文简报已交付。' }],
          structuredContent: {
            status: 'delivered',
            title: result.report?.title ?? '',
            itemCount,
            sources,
            downloads: result.downloads,
            ...(Object.keys(result.refused_image_hosts ?? {}).length && {
              refusedImageHosts: result.refused_image_hosts
            }),
            notice:
              '【给助手的说明】图文简报已由系统直接交付到当前对话，用户已经能看到正文、配图和来源。' +
              '不需要复述简报内容，也不要输出配图链接或“配图出处”这类文字。' +
              '只需用一两句话说明结果：本期主题、共几条、来自哪些来源。' +
              '用户明确要求看文字版时，再给出 downloads.brief 链接。' +
              refusedImageHostsNotice(
                result.refused_image_hosts,
                '简报',
                deliveredSummary('简报', result.report?.title, itemCount, sources)
              )
          },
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
