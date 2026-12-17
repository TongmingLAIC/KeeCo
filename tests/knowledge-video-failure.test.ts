import { afterEach, expect, it, vi } from 'vitest';

// A video used to report every speech failure as "the provider refused this
// voice, choose another voice". The failing request in that incident never
// reached the provider at all, so the advice sent the user to change
// something that could not fix it. These tests pin each failure class to
// advice that names the action that can actually fix it, and pin that the
// operator log receives the classified detail without the narration.

const adapter = new URL(
  '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs',
  import.meta.url
);
const { createPluginEngine, videoFailureGuidance } = await import(adapter.href);
const { refusedImageHostQuestion, refusedImageHostsNotice, deliveredSummary } = await import(
  new URL(
    '../packages/plugins/src/modules/knowledge-subscription/engine/refused-image-hosts.mjs',
    import.meta.url
  ).href
);

const diagnostic = {
  url: 'https://tts.example.test/v1/audio/speech',
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  inputChars: 15,
  reason: 'ECONNREFUSED',
  segmentIndex: 0,
  segmentCount: 12
};
const speechError = (code: string, detail: Record<string, unknown> = diagnostic) =>
  Object.assign(new Error(code), { speechDiagnostic: detail });

// A brief's picture, as `artifacts.read` hands it back: a 1×1 PNG.
const imageId = '0199a000-0000-7000-8000-000000000001';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
).toString('base64');
const report = (imageIds: string[] = [imageId]) => ({
  report: '简报内容',
  imageIds,
  sourceNames: {},
  briefId: 'b'
});
const answer = { content: JSON.stringify({ segments: ['第一句口播', '第二句口播'] }) };
// The script shape the prompt now asks for: one entry per story.
const storiesAnswer = {
  content: JSON.stringify({
    stories: [{ title: '第一条新闻', sentences: ['第一句口播', '第二句口播'] }]
  })
};

/**
 * Runs one `knowledge.video` call whose speech synthesis fails with `error`.
 * `video` controls what the host answers when the adapter asks whether video
 * is possible; `calls` collects every host operation in order.
 */
const failingVideo = async (
  error: unknown,
  logged: string[] = [],
  video: { available: boolean; code?: string; message?: string } | 'absent' = {
    available: true
  },
  calls: string[] = [],
  // Each `model.chat` call consumes the next answer; the last one repeats.
  answers: { content: string }[] = [storiesAnswer],
  // Receives the arguments of each `speech.synthesize` call.
  spoken: unknown[] = [],
  // The brief the video reads; a pictureless one by default has one picture.
  brief: ReturnType<typeof report> = report()
) => {
  const engine = await createPluginEngine({
    configuration: {
      bundledInterpreter: import.meta.resolve('pyodide'),
      // A stale snapshot: the page may since have cleared these paths.
      ffmpeg: '/usr/bin/ffmpeg',
      ffprobe: '/usr/bin/ffprobe'
    }
  });
  const host = {
    call: async (operation: string, value?: unknown) => {
      calls.push(operation);
      if (operation === 'artifacts.context') return brief;
      if (operation === 'artifacts.read') return { mime: 'image/png', body: png };
      if (operation === 'model.chat') return answers.length > 1 ? answers.shift()! : answers[0];
      if (operation === 'video.availability') {
        if (video === 'absent') throw new Error('unexpected host operation: ' + operation);
        return video;
      }
      if (operation === 'speech.synthesize') {
        spoken.push(value);
        throw error;
      }
      if (operation === 'progress.report') {
        // The host progress port rejects anything longer than 240 characters.
        // A failure note over that used to replace the guidance with "Too big".
        const message = (value as { message?: string } | undefined)?.message ?? '';
        if (message.length > 240)
          throw new Error('Too big: expected string to have <=240 characters');
        return null;
      }
      throw new Error('unexpected host operation: ' + operation);
    }
  };
  const error_ = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    logged.push(parts.map((part) => String(part)).join(' '));
  });
  try {
    return await engine.call({
      host,
      toolName: 'knowledge.video',
      arguments: {},
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      runId: 'run-' + Math.random()
    });
  } finally {
    error_.mockRestore();
  }
};
const message = (result: { structuredContent?: { message?: string } }) =>
  result.structuredContent?.message ?? '';

afterEach(() => vi.restoreAllMocks());

it('names the action that fixes each failure class', () => {
  const unreachable = videoFailureGuidance('app_host_speech_upstream_unreachable');
  expect(unreachable).toContain('无法连接到语音供应商');
  expect(unreachable).toContain('网络');
  expect(unreachable).not.toContain('换成');

  const rejected = videoFailureGuidance('app_host_speech_upstream_rejected_400');
  expect(rejected).toContain('音色');

  expect(videoFailureGuidance('app_host_speech_upstream_rejected_401')).toContain('身份验证');
  expect(videoFailureGuidance('app_host_speech_upstream_rejected_403')).toContain('身份验证');
  expect(videoFailureGuidance('app_host_speech_upstream_rejected_404')).toContain('接口地址');
  expect(videoFailureGuidance('app_host_speech_upstream_rejected_429')).toContain('稍后重试');
  expect(videoFailureGuidance('app_host_speech_upstream_rejected_503')).toContain('稍后重试');
  expect(videoFailureGuidance('app_host_speech_upstream_interrupted')).toContain('中途断开');
  expect(videoFailureGuidance('knowledge_video_host_unavailable')).toContain('FFmpeg');
  // The FFmpeg guidance walks through installing it on each desktop platform and
  // then filling in both paths, so someone without it can act on it directly.
  // Windows is the manual download: a fixed folder is predictable and survives
  // upgrades, unlike a package-managed folder whose name carries the version.
  const ffmpeg = videoFailureGuidance('knowledge_video_host_unavailable');
  expect(ffmpeg).toContain('本机当前没有可用的 FFmpeg');
  expect(ffmpeg).toContain('https://www.gyan.dev/ffmpeg/builds/');
  expect(ffmpeg).toContain('C:\\ffmpeg\\bin');
  expect(ffmpeg).toContain('Path');
  expect(ffmpeg).not.toContain('winget');
  for (const platform of ['brew install ffmpeg', 'apt install ffmpeg'])
    expect(ffmpeg).toContain(platform);
  // Each platform also learns how to look the path up before filling it in.
  expect(ffmpeg).toContain('where ffmpeg');
  expect(ffmpeg).toContain('where ffprobe');
  expect(ffmpeg).toContain('which ffmpeg');
  expect(ffmpeg).toContain('绝对路径');
  expect(ffmpeg).toContain('ffprobe.exe');
  expect(ffmpeg).toContain('保存即生效');
  // Blank lines keep each platform and each step as its own paragraph.
  expect(ffmpeg.split('\n\n').length).toBeGreaterThanOrEqual(6);
  expect(ffmpeg).toContain('**第一步：安装 FFmpeg**');
  expect(ffmpeg).toContain('**第二步：填写路径**');
  expect(ffmpeg).toContain('**Windows**');
  expect(ffmpeg).toContain('**怎么查路径 · Windows**');
  expect(ffmpeg).toContain('**怎么查路径 · macOS 或 Linux**');
  const windowsPath = ffmpeg.indexOf('**怎么查路径 · Windows**');
  const unixPath = ffmpeg.indexOf('**怎么查路径 · macOS 或 Linux**');
  expect(windowsPath).toBeGreaterThan(-1);
  expect(ffmpeg.slice(windowsPath, unixPath)).not.toContain('which ffmpeg');
});

it('asks to admit a refused image CDN with a popup question and two options', () => {
  const question = refusedImageHostQuestion('简报', 'storage.googleapis.com', ['谷歌博客']);
  expect(question.length).toBeLessThanOrEqual(160);
  expect(question).toBe(
    '本次简报中，来源「谷歌博客」的配图因域名「storage.googleapis.com」未放行而未显示，请问是否要放行该域名以在后续简报中显示配图？'
  );
  const notice = refusedImageHostsNotice({ 'storage.googleapis.com': ['谷歌博客'] }, '视频');
  expect(notice).toContain('session.question');
  expect(notice).toContain('options：["放行", "暂不放行"]');
  expect(notice).toContain('第一步：写总结');
  expect(notice).toContain('不要出现“是否放行”');
  expect(notice).toContain('本次视频中，来源「谷歌博客」');
  expect(notice).not.toContain('请在回复中');
  expect(notice).not.toContain('原样使用，不要改写：');
  // With a summary, the reply after the save has to open with it.
  const withSummary = refusedImageHostsNotice(
    { 'storage.googleapis.com': ['谷歌博客'] },
    '简报',
    deliveredSummary('简报', '2026年11月下旬科技前沿动态', 3, ['huggingface'])
  );
  expect(withSummary).toContain(
    '以这句总结开头，原样使用，不要改写：本次简报本期主题为2026年11月下旬科技前沿动态，共包含3条内容，来源为huggingface。'
  );
  expect(withSummary).toContain('也不要建议用户重新生成');
  expect(deliveredSummary('视频', '', 0, [])).toBe('');
  // Two hosts used to be saved one at a time, as each answer came in. The
  // notice now names the steps in order and forbids touching the config tools
  // until the last question has been answered.
  const twoHosts = refusedImageHostsNotice({
    'cdn-avatars.huggingface.co': ['huggingface'],
    'cdn-uploads.huggingface.co': ['huggingface']
  });
  expect(twoHosts).toContain('把下面列出的 2 个域名全部问完');
  expect(twoHosts).toContain(
    '最后一个域名得到回答之前，禁止调用 knowledge.config.get 和 knowledge.config.save'
  );
  expect(twoHosts).toContain('禁止问一个域名就保存一次');
  expect(twoHosts).toContain('再调用 knowledge.config.save 整体保存一次');
  const ask = twoHosts.indexOf('第二步：');
  const save = twoHosts.indexOf('第三步：');
  expect(ask).toBeGreaterThan(-1);
  expect(save).toBeGreaterThan(ask);
  // Every question is listed between the ask step and the save step.
  expect(twoHosts.slice(ask, save)).toContain('cdn-avatars.huggingface.co');
  expect(twoHosts.slice(ask, save)).toContain('cdn-uploads.huggingface.co');
});

// A brief whose every picture sits on a CDN the allowlist refused reaches the
// video with no pictures. The renderer refuses that with its own
// `host_video_image_count_invalid`, which used to surface as the generic
// "check FFmpeg and the voice" — advice that sent people to change two things
// that were fine. The real cause is named, and no narration is synthesized
// for a video that cannot be assembled.
it('names a pictureless brief as the reason instead of blaming FFmpeg or the voice', async () => {
  const calls: string[] = [];
  const result = await failingVideo(
    speechError('app_host_speech_upstream_unreachable'),
    [],
    { available: true },
    calls,
    [answer],
    [],
    report([])
  );
  expect(result.isError).toBe(true);
  expect(message(result)).toBe(videoFailureGuidance('knowledge_video_no_images'));
  expect(message(result)).toContain('这份简报里没有可用的配图');
  expect(message(result)).toContain('不需要改动');
  expect(message(result)).not.toContain('请检查本机 FFmpeg 与配音配置');
  // The check comes before synthesis, so no speech is spent on it.
  expect(calls).not.toContain('speech.synthesize');
  expect(calls).not.toContain('video.render');
});

it("classifies the renderer's own codes so each one gets its real next step", () => {
  // `errorCode` used to accept only `knowledge_` and `app_host_` codes, so a
  // renderer refusal fell through to the generic fallback.
  const noImages = videoFailureGuidance('host_video_image_count_invalid');
  expect(noImages).toContain('这份简报里没有可用的配图');
  expect(videoFailureGuidance('host_video_paths_invalid')).toContain('绝对路径');
  expect(videoFailureGuidance('host_video_codec_invalid')).toContain('不支持所需的视频编码');
  expect(videoFailureGuidance('host_video_render_failed')).toContain('渲染画面时出错');
  expect(videoFailureGuidance('host_video_cancelled')).toContain('已被取消');
  for (const code of [
    'host_video_image_count_invalid',
    'host_video_paths_invalid',
    'host_video_codec_invalid',
    'host_video_render_failed'
  ])
    expect(videoFailureGuidance(code)).not.toContain('请检查本机 FFmpeg 与配音配置');
});

it('does not tell the user to change the voice when the provider was never reached', async () => {
  const result = await failingVideo(speechError('app_host_speech_upstream_unreachable'));
  expect(result.isError).toBe(true);
  expect(message(result)).toBe(videoFailureGuidance('app_host_speech_upstream_unreachable'));
  expect(message(result)).not.toContain('拒绝了这次配音');
});

it('tells the user to change the voice only when the provider rejected the request', async () => {
  const result = await failingVideo(speechError('app_host_speech_upstream_rejected_400'));
  expect(message(result)).toContain('换成该模型支持的音色');
});

it('logs the classified detail of the failed synthesis, without the narration', async () => {
  const logged: string[] = [];
  await failingVideo(speechError('app_host_speech_upstream_unreachable'), logged);
  const line = logged.find((entry) => entry.startsWith('knowledge video failed:'));
  expect(line).toBeDefined();
  const detail = JSON.parse(line!.slice('knowledge video failed:'.length));
  expect(detail).toMatchObject({
    code: 'app_host_speech_upstream_unreachable',
    tool: 'knowledge.video',
    detail: {
      url: 'https://tts.example.test/v1/audio/speech',
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      reason: 'ECONNREFUSED',
      segmentIndex: 0,
      segmentCount: 12
    }
  });
  expect(line).not.toContain('口播');
});

it('keeps only known diagnostic keys, so nothing else can ride into the log', async () => {
  const logged: string[] = [];
  const result = await failingVideo(
    speechError('app_host_speech_upstream_rejected_400', {
      ...diagnostic,
      input: '不应进入日志的口播正文',
      authorization: 'Bearer sk-live-secret',
      nested: { secret: 'x' }
    } as Record<string, unknown>),
    logged
  );
  const line = logged.find((entry) => entry.startsWith('knowledge video failed:'))!;
  expect(line).not.toContain('口播正文');
  expect(line).not.toContain('sk-live-secret');
  expect(JSON.stringify(result)).not.toContain('口播正文');
  expect(JSON.stringify(result)).not.toContain('sk-live-secret');
});

it('still reports an unclassified failure with the generic retry advice', async () => {
  const result = await failingVideo(new Error('something unexpected'));
  expect(message(result)).toContain('本次视频未完成');
});

// The page owns the FFmpeg paths and applies edits at once. The adapter used to
// trust the registration snapshot, so a path cleared on the page still let a
// video run. The host is now asked whether video is possible right now.
it('stops before any narration when the host says video is unavailable', async () => {
  const calls: string[] = [];
  const result = await failingVideo(
    new Error('must not be reached'),
    [],
    { available: false },
    calls
  );
  expect(result.isError).toBe(true);
  expect(message(result)).toBe(videoFailureGuidance('knowledge_video_host_unavailable'));
  expect(message(result)).toContain('FFmpeg');
  // Asked first, and nothing expensive was started once the answer was no.
  expect(calls[0]).toBe('video.availability');
  expect(calls).not.toContain('artifacts.context');
  expect(calls).not.toContain('model.chat');
  expect(calls).not.toContain('speech.synthesize');
  expect(calls).not.toContain('video.render');
});

it('stops before the script is drafted when the host says the narration voice is not ready', async () => {
  const calls: string[] = [];
  const reason =
    '当前的语音模型和音色还没有验证。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域点击“验证配音”，通过后再生成视频。';
  const result = await failingVideo(
    new Error('must not be reached'),
    [],
    { available: false, code: 'app_host_speech_unverified', message: reason },
    calls
  );
  expect(result.isError).toBe(true);
  // The host's own reason is relayed as is, not replaced by the FFmpeg guidance.
  expect(message(result)).toBe(reason);
  expect(calls[0]).toBe('video.availability');
  // The narration script is the expensive step; it was never drafted.
  expect(calls).not.toContain('artifacts.context');
  expect(calls).not.toContain('model.chat');
  expect(calls).not.toContain('speech.synthesize');
  expect(calls).not.toContain('video.render');
});

it('treats a host that cannot answer as unavailable instead of using the stale snapshot', async () => {
  const calls: string[] = [];
  const result = await failingVideo(new Error('must not be reached'), [], 'absent', calls);
  expect(result.isError).toBe(true);
  expect(message(result)).toBe(videoFailureGuidance('knowledge_video_host_unavailable'));
  expect(calls).not.toContain('speech.synthesize');
});

it('runs the video when the host confirms it is available', async () => {
  const calls: string[] = [];
  const result = await failingVideo(
    speechError('app_host_speech_upstream_unreachable'),
    [],
    {
      available: true
    },
    calls
  );
  // Availability is asked before the pipeline reads the brief or writes the script.
  expect(calls[0]).toBe('video.availability');
  expect(calls).toContain('artifacts.context');
  expect(calls).toContain('model.chat');
  expect(calls).toContain('speech.synthesize');
  expect(message(result)).toBe(videoFailureGuidance('app_host_speech_upstream_unreachable'));
});

// Narration is a light trim of the brief: two stories run about a minute
// (roughly 260–420 characters). A sentence over 80 characters or a script
// outside 240–520 is rewritten once; a draft past the host speech ceiling is
// trimmed, anything still merely long is spoken as-is.
const longSentence = '很长的句子'.repeat(17);
const narrationAnswers = (first: string, retry: string) => [{ content: first }, { content: retry }];
const spokenTo = (calls: string[], operation: string) =>
  calls.filter((call) => call === operation).length;

it('rewrites an over-long narration once with the concrete overage, then uses the retry', async () => {
  const calls: string[] = [];
  const prompts: string[] = [];
  // Capture the system prompt of each model call to check the retry names the overage.
  const original = await createPluginEngine({
    configuration: {
      bundledInterpreter: import.meta.resolve('pyodide'),
      ffmpeg: '/usr/bin/ffmpeg',
      ffprobe: '/usr/bin/ffprobe'
    }
  });
  const host = {
    call: async (operation: string, value: { messages?: { content: string }[] }) => {
      calls.push(operation);
      if (operation === 'artifacts.context') return report();
      if (operation === 'artifacts.read') return { mime: 'image/png', body: png };
      if (operation === 'model.chat') {
        prompts.push(value.messages![0]!.content);
        return spokenTo(calls, 'model.chat') === 1
          ? {
              content: JSON.stringify({
                stories: [{ title: '第一条新闻', sentences: ['短句', longSentence] }]
              })
            }
          : storiesAnswer;
      }
      if (operation === 'video.availability') return { available: true };
      if (operation === 'speech.synthesize')
        throw speechError('app_host_speech_upstream_unreachable');
      if (operation === 'progress.report') {
        const message = (value as { message?: string } | undefined)?.message ?? '';
        if (message.length > 240)
          throw new Error('Too big: expected string to have <=240 characters');
        return null;
      }
      throw new Error('unexpected host operation: ' + operation);
    }
  };
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = await original.call({
      host,
      toolName: 'knowledge.video',
      arguments: {},
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      runId: 'run-' + Math.random()
    });
    expect(spokenTo(calls, 'model.chat')).toBe(2);
    expect(prompts[0]).not.toContain('上一稿不符合要求');
    expect(prompts[1]).toContain('上一稿不符合要求');
    expect(prompts[1]).toContain('单句最长');
    expect(prompts[1]).toContain('80 字上限');
    // The retry was accepted, so synthesis was reached with the short script.
    expect(calls).toContain('speech.synthesize');
    expect(message(result)).toBe(videoFailureGuidance('app_host_speech_upstream_unreachable'));
  } finally {
    quiet.mockRestore();
  }
});

it('uses a script that is still over the target on the retry instead of failing', async () => {
  const calls: string[] = [];
  // 14 sentences × 42 characters = 588: over the 520-character target, inside
  // the host's 800-character ceiling, so it is usable speech once accepted.
  const over = JSON.stringify({
    stories: [
      { title: '第一条新闻', sentences: Array.from({ length: 7 }, () => '四十字'.repeat(14)) },
      { title: '第二条新闻', sentences: Array.from({ length: 7 }, () => '四十字'.repeat(14)) }
    ]
  });
  const spoken: unknown[] = [];
  const result = await failingVideo(
    speechError('app_host_speech_upstream_unreachable'),
    [],
    { available: true },
    calls,
    narrationAnswers(over, over),
    spoken
  );
  expect(spokenTo(calls, 'model.chat')).toBe(2);
  // The long script went on to synthesis rather than ending the video.
  expect(calls).toContain('speech.synthesize');
  expect(spoken).toEqual([{ segments: Array.from({ length: 14 }, () => '四十字'.repeat(14)) }]);
  expect(result.isError).toBe(true);
  expect(message(result)).toBe(videoFailureGuidance('app_host_speech_upstream_unreachable'));
  expect(message(result)).not.toContain('字数上限');
});

it('trims a script that exceeds even the host ceiling before it reaches synthesis', async () => {
  const calls: string[] = [];
  // 30 sentences × 150 characters: past the host's 24-sentence and 100-character
  // limits, which would make synthesis fail. It is cut to whole sentences inside
  // the ceiling so the video is still made from the front of the script.
  const huge = JSON.stringify({
    stories: [
      { title: '第一条新闻', sentences: Array.from({ length: 30 }, () => '字'.repeat(150)) }
    ]
  });
  const spoken: unknown[] = [];
  await failingVideo(
    speechError('app_host_speech_upstream_unreachable'),
    [],
    { available: true },
    calls,
    narrationAnswers(huge, huge),
    spoken
  );
  expect(calls).toContain('speech.synthesize');
  const segments = (spoken[0] as { segments: string[] }).segments;
  expect(segments.length).toBeGreaterThan(0);
  expect(segments.length).toBeLessThanOrEqual(24);
  expect(segments.every((s) => s.length <= 100)).toBe(true);
  expect(segments.join('').length).toBeLessThanOrEqual(800);
  // The opening is kept, so the narration still starts where the script does.
  expect(segments[0]).toBe('字'.repeat(100));
});

it('accepts a script that is within the budget on the first attempt without a rewrite', async () => {
  const calls: string[] = [];
  // Inside the spoken range: 10 sentences × 40 characters = 400 characters.
  const within = JSON.stringify({
    stories: [
      {
        title: '第一条新闻',
        sentences: Array.from({ length: 5 }, () => '刚好四十个字符的句子'.repeat(4))
      },
      {
        title: '第二条新闻',
        sentences: Array.from({ length: 5 }, () => '刚好四十个字符的句子'.repeat(4))
      }
    ]
  });
  await failingVideo(
    speechError('app_host_speech_upstream_unreachable'),
    [],
    { available: true },
    calls,
    [within, 'must not be requested'].map((content) => ({ content }))
  );
  expect(spokenTo(calls, 'model.chat')).toBe(1);
  expect(calls).toContain('speech.synthesize');
});

// The renderer's refusal travels through `errorCode`, which decides whether a
// code is a code at all. This runs the real engine so the classification is
// what is tested, not just the guidance table.
it('relays a renderer refusal through the engine with the guidance for that code', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const engine = await createPluginEngine({
      configuration: {
        bundledInterpreter: import.meta.resolve('pyodide'),
        ffmpeg: '/usr/bin/ffmpeg',
        ffprobe: '/usr/bin/ffprobe'
      }
    });
    const speech = {
      audio: Buffer.from('audio').toString('base64'),
      subtitles: Buffer.from('1\n00:00:00,000 --> 00:00:01,000\n第一句口播\n').toString('base64'),
      segments: [
        { start: 0, end: 3 },
        { start: 3, end: 6 }
      ],
      duration: 6,
      provider: 'gateway-tts',
      voice: 'Cherry'
    };
    for (const [refusal, expected] of [
      ['host_video_image_count_invalid', '这份简报里没有可用的配图'],
      ['host_video_codec_invalid', '不支持所需的视频编码'],
      ['host_video_render_failed: x264 not found', '渲染画面时出错']
    ] as const) {
      const result = await engine.call({
        host: {
          call: async (operation: string) => {
            if (operation === 'artifacts.context') return report();
            if (operation === 'artifacts.read') return { mime: 'image/png', body: png };
            if (operation === 'model.chat') return storiesAnswer;
            if (operation === 'video.availability') return { available: true };
            if (operation === 'speech.synthesize') return speech;
            if (operation === 'ids.allocate') return { id: imageId };
            if (operation === 'video.render') throw new Error(refusal);
            if (operation === 'progress.report') return null;
            throw new Error('unexpected host operation: ' + operation);
          }
        },
        toolName: 'knowledge.video',
        arguments: {},
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        runId: 'render-' + refusal
      });
      expect(result.isError).toBe(true);
      expect(message(result)).toContain(expected);
      expect(message(result)).not.toContain('请检查本机 FFmpeg 与配音配置');
    }
  } finally {
    quiet.mockRestore();
  }
});

/**
 * Runs one `knowledge.video` call where every host operation succeeds except
 * as overridden. `brief` is what `artifacts.context` returns, `network` what
 * `network.request` answers for each pending URL (a function of the URL, or a
 * value to throw), `render` what `video.render` does. The video port is asked
 * before anything else and is always available.
 */
const renderedVideo = {
  video: Buffer.from('mp4').toString('base64'),
  duration: 73,
  streams: [
    { type: 'video', codec: 'h264' },
    { type: 'audio', codec: 'aac' }
  ]
};
const completeVideo = async (
  options: {
    brief?: Omit<ReturnType<typeof report>, 'report'> & {
      pendingImages?: string[];
      pendingImageSources?: Record<string, string>;
      pendingImageArticles?: Record<string, string>;
      articleImages?: Record<string, string[]>;
      refusedImageHosts?: Record<string, string[]>;
      report: string | (typeof storyboard)['report'];
    };
    network?: Record<
      string,
      (() => { contentType: string; body: string }) | { contentType: string; body: string } | Error
    >;
    render?: () => unknown;
    /** The arguments of the one `video.render` call. */
    rendered?: unknown[];
    /** What `model.chat` answers; the stories fixture by default. */
    answer?: { content: string };
  },
  calls: string[] = []
) => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const engine = await createPluginEngine({
      configuration: {
        bundledInterpreter: import.meta.resolve('pyodide'),
        ffmpeg: '/usr/bin/ffmpeg',
        ffprobe: '/usr/bin/ffprobe'
      }
    });
    return await engine.call({
      host: {
        call: async (operation: string, value: { url?: string }) => {
          calls.push(operation);
          if (operation === 'video.availability') return { available: true };
          if (operation === 'artifacts.context') return options.brief ?? report();
          if (operation === 'artifacts.read') return { mime: 'image/png', body: png };
          if (operation === 'model.chat') return options.answer ?? storiesAnswer;
          if (operation === 'progress.report') return null;
          if (operation === 'speech.synthesize') {
            // Every sentence measures three seconds, whatever the script's shape.
            const count = (value as { segments: string[] }).segments.length;
            return {
              audio: Buffer.from('audio').toString('base64'),
              subtitles: Buffer.from('1\n00:00:00,000 --> 00:00:01,000\n第一句口播\n').toString(
                'base64'
              ),
              segments: Array.from({ length: count }, (_, at) => ({
                start: at * 3,
                end: (at + 1) * 3
              })),
              duration: count * 3,
              provider: 'gateway-tts',
              voice: 'Cherry'
            };
          }
          if (operation === 'network.request') {
            const reply = options.network?.[value.url!];
            if (reply instanceof Error) throw reply;
            if (!reply) throw new Error('unexpected network request: ' + value.url);
            return typeof reply === 'function' ? reply() : reply;
          }
          if (operation === 'ids.allocate') return { id: imageId };
          if (operation === 'video.render') {
            const rendered = options.render?.();
            if (rendered instanceof Error) throw rendered;
            options.rendered?.push(value);
            return rendered ?? renderedVideo;
          }
          if (operation === 'artifacts.write') return { id: imageId, mime: 'video/mp4' };
          if (operation === 'artifacts.deliver') return null;
          throw new Error('unexpected host operation: ' + operation);
        }
      },
      toolName: 'knowledge.video',
      arguments: {},
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      runId: 'complete-' + Math.random()
    });
  } finally {
    quiet.mockRestore();
  }
};

// A brief that published no picture, because its CDN was not admitted yet,
// still names the article's pending URLs. Once the person admits the host,
// the video pass re-downloads them: the same brief becomes a video without a
// second brief having to be generated.
it('makes a video from a pictureless brief by fetching its pending URLs once the CDN is admitted', async () => {
  const calls: string[] = [];
  const url = 'https://cdn-uploads.huggingface.co/a.png';
  const result = await completeVideo(
    {
      brief: {
        ...report([]),
        pendingImages: [url],
        pendingImageSources: { [url]: 'huggingface' },
        refusedImageHosts: { 'cdn-uploads.huggingface.co': ['huggingface'] }
      },
      network: {
        [url]: { contentType: 'image/png', body: png }
      }
    },
    calls
  );
  expect(result.isError).toBe(false);
  expect(calls).toContain('network.request');
  expect(calls).toContain('speech.synthesize');
  expect(result.structuredContent).toMatchObject({ status: 'delivered' });
  expect(result.structuredContent).not.toHaveProperty('refusedImageHosts');
});

// A video with one picture but more refused ones used to end without a
// question: the host the video pass saw refused was dropped unless the brief
// had recorded that exact host. It is now attributed to the article the
// pending URL came from, so the person is asked about every refused CDN.
it('asks about a CDN refused during the video even when the brief did not record that host', async () => {
  const calls: string[] = [];
  const ok = 'https://admitted.example.org/a.png';
  const refused = 'https://cdn-avatars.huggingface.co/b.png';
  const result = await completeVideo(
    {
      brief: {
        ...report(),
        pendingImages: [ok, refused],
        pendingImageSources: { [ok]: 'huggingface', [refused]: 'huggingface' },
        refusedImageHosts: {}
      },
      network: {
        [ok]: { contentType: 'image/png', body: png },
        [refused]: new Error('app_host_network_scope_denied')
      }
    },
    calls
  );
  expect(result.isError).toBe(false);
  expect(result.structuredContent).toMatchObject({
    status: 'delivered',
    refusedImageHosts: { 'cdn-avatars.huggingface.co': ['huggingface'] }
  });
  const notice = String(result.structuredContent?.notice);
  expect(notice).toContain('本次视频');
  expect(notice).toContain('来源 huggingface，域名 cdn-avatars.huggingface.co');
  expect(notice).toContain('session.question');
  expect(notice).toContain('options：["放行", "暂不放行"]');
  // The video summary is kept as the opening of the reply that follows the save.
  expect(notice).toContain('以这句总结开头，原样使用，不要改写：');
  expect(notice).toContain(result.structuredContent?.summary as string);
});

// The script is now one entry per story, so each story gets its own title card
// and its own pictures. A model that still answers in the older flat shape
// must not lose the video: it becomes one story, titled after the edition.
it('makes one story from a draft in the older flat shape', async () => {
  const calls: string[] = [];
  const result = await failingVideo(
    speechError('app_host_speech_upstream_unreachable'),
    [],
    { available: true },
    calls,
    [answer]
  );
  // It was the speech that failed, not the script: synthesis was reached.
  expect(message(result)).toBe(videoFailureGuidance('app_host_speech_upstream_unreachable'));
  expect(calls).toContain('speech.synthesize');
});

// The brief records which article owns which picture. A story shows the
// pictures of the articles it cites; one with none borrows from the story
// that has the most, and the lender keeps at least one of its own.
const storyboard = {
  report: {
    title: '2026-11-25 科技趣闻日报：AI 手搓 MV',
    items: [
      { title: '第一条新闻', text: '…', sources: ['S1'] },
      { title: '第二条新闻', text: '…', sources: ['S2'] },
      { title: '第三条新闻', text: '…', sources: ['S3'] }
    ]
  },
  imageIds: [
    '0199a000-0000-7000-8000-000000000001',
    '0199a000-0000-7000-8000-000000000002',
    '0199a000-0000-7000-8000-000000000003'
  ],
  articleImages: {
    S1: ['0199a000-0000-7000-8000-000000000001', '0199a000-0000-7000-8000-000000000002'],
    S2: ['0199a000-0000-7000-8000-000000000003']
  },
  sourceNames: { S1: '量子位', S2: '机器之心', S3: 'InfoQ' },
  briefId: 'b'
};
const threeStories = {
  content: JSON.stringify({
    stories: [
      { title: '第一条新闻', sentences: ['第一句', '第二句', '第三句'] },
      { title: '第二条新闻', sentences: ['第一句', '第二句'] },
      { title: '第三条新闻', sentences: ['第一句', '第二句'] }
    ]
  })
};
type StoryRender = {
  orientation: string;
  title: string;
  sources: string[];
  stories: Array<{ title: string; imageIndexes: number[]; start: number; end: number }>;
};

it('gives each story the pictures of the articles it cites, and none to one with none of its own', async () => {
  const rendered: unknown[] = [];
  const result = await completeVideo({ brief: storyboard, rendered, answer: threeStories }, []);
  expect(result.isError).toBe(false);
  const input = rendered[0] as StoryRender;
  // Story one owns two pictures, story two owns one, story three owns none and
  // is not lent another's: the renderer holds its title card instead.
  expect(input.stories.map((story) => story.imageIndexes)).toEqual([[0, 1], [2], []]);
  expect(input.stories.map((story) => story.title)).toEqual([
    '第一条新闻',
    '第二条新闻',
    '第三条新闻'
  ]);
  // The windows are where the host measured each story's sentences: three
  // seconds each, in script order.
  expect(input.stories.map((story) => [story.start, story.end])).toEqual([
    [0, 9],
    [9, 15],
    [15, 21]
  ]);
  expect(input.title).toBe('2026-11-25 科技趣闻日报：AI 手搓 MV');
  expect(input.sources).toEqual(['量子位', '机器之心', 'InfoQ']);
  // The canvas the host decided for the plan reaches the renderer; the
  // default here is the landscape the tool's own call carries.
  expect(input.orientation).toBe('landscape');
});

it('gives a picture nobody owns to a story that has its own, never to one without', async () => {
  const rendered: unknown[] = [];
  // The third picture's owner is not recorded, so it belongs to nobody. Only
  // the first story has a picture of its own, so the loose one goes to it; the
  // other two are not given a picture they cannot call their own.
  await completeVideo(
    {
      brief: {
        ...storyboard,
        articleImages: {
          S1: ['0199a000-0000-7000-8000-000000000001', '0199a000-0000-7000-8000-000000000002']
        }
      },
      rendered,
      answer: threeStories
    },
    []
  );
  const input = rendered[0] as StoryRender;
  expect(input.stories.map((story) => story.imageIndexes)).toEqual([[0, 1, 2], [], []]);
});

it('deals the pictures round when the brief recorded no owner at all', async () => {
  const rendered: unknown[] = [];
  // A brief from before owners were recorded: every picture is loose. They are
  // not all left out, but dealt round by how long each story speaks.
  await completeVideo(
    {
      brief: { ...storyboard, articleImages: {} },
      rendered,
      answer: threeStories
    },
    []
  );
  const input = rendered[0] as StoryRender;
  const dealt = input.stories.map((story) => story.imageIndexes);
  expect(dealt.flat().sort()).toEqual([0, 1, 2]);
  expect(dealt.every((list) => list.length === 1)).toBe(true);
});

it('passes the canvas the host decided on to the renderer as portrait', async () => {
  const calls: string[] = [];
  const rendered: unknown[] = [];
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const engine = await createPluginEngine({
      configuration: { bundledInterpreter: import.meta.resolve('pyodide') }
    });
    const result = await engine.call({
      host: {
        call: async (operation: string, value: { segments?: string[] }) => {
          calls.push(operation);
          if (operation === 'video.availability') return { available: true };
          if (operation === 'artifacts.context') return storyboard;
          if (operation === 'artifacts.read') return { mime: 'image/png', body: png };
          if (operation === 'model.chat') return threeStories;
          if (operation === 'progress.report') return null;
          if (operation === 'speech.synthesize')
            return {
              audio: Buffer.from('audio').toString('base64'),
              subtitles: Buffer.from('').toString('base64'),
              segments: (value.segments ?? []).map((_, at) => ({
                start: at * 3,
                end: (at + 1) * 3
              })),
              duration: (value.segments ?? []).length * 3,
              provider: 'gateway-tts',
              voice: 'Cherry'
            };
          if (operation === 'ids.allocate') return { id: imageId };
          if (operation === 'video.render') {
            rendered.push(value);
            return renderedVideo;
          }
          if (operation === 'artifacts.write') return { id: imageId, mime: 'video/mp4' };
          if (operation === 'artifacts.deliver') return null;
          throw new Error('unexpected host operation: ' + operation);
        }
      },
      toolName: 'knowledge.video',
      // What the host's prepare() attaches for a plan set to portrait.
      arguments: { orientation: 'portrait' },
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      runId: 'portrait-' + Math.random()
    });
    expect(result.isError).toBe(false);
    expect((rendered[0] as StoryRender).orientation).toBe('portrait');
  } finally {
    quiet.mockRestore();
  }
});
