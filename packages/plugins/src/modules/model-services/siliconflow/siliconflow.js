globalThis.request = function ({ protocol, operation, model, body }) {
  if (protocol === 'video.generations') {
    const frame = (file) => 'data:' + file.media_type + ';base64,' + file.data;
    if (body.returnLastFrame) throw Error('Last frame output unavailable');
    const result = { model, prompt: body.prompt };
    if (model === 'MiniMaxAI/MiniMax-H3') {
      if (body.seconds < 5 || body.seconds > 15)
        throw Error('Expected a duration of 5 to 15 seconds');
      const [w, h] = body.size.split('x').map(Number);
      const ratio = ['1:1', '3:4', '4:3', '9:16', '16:9', '21:9'].find((r) => {
        const [x, y] = r.split(':').map(Number);
        return Math.abs(w / h - x / y) < 0.005;
      });
      if (!ratio) throw Error('Unsupported video aspect ratio');
      const images = [];
      if (body.image) images.push({ role: 'first_frame', url: frame(body.image) });
      if (body.lastFrame) images.push({ role: 'last_frame', url: frame(body.lastFrame) });
      return {
        ...result,
        duration: body.seconds,
        ratio,
        resolution: Math.min(w, h) <= 480 ? '480p' : '768p',
        ...(images.length && { images })
      };
    }
    if (
      !model.startsWith('Wan-AI/') ||
      body.lastFrame ||
      body.seconds !== 5 ||
      !['1280x720', '720x1280', '960x960'].includes(body.size)
    )
      throw Error('Unsupported Wan video options');
    return { ...result, image_size: body.size, ...(body.image && { image: frame(body.image) }) };
  }
  if (operation === 'model.siliconflow.completion') return { model, ...body, stream: false };
  if (protocol === 'model.extension') {
    const type = operation === 'model.siliconflow.judgment' ? 'noul' : operation.split('.').pop();
    const answer = { type, instructions: body.question };
    if (type === 'choice') {
      answer.criteria = Object.fromEntries(
        body.criteria.map(({ name, description }) => [name, description])
      );
      if (Object.keys(answer.criteria).length !== body.criteria.length)
        throw Error('Duplicate choices');
    }
    if (type === 'score') answer.criteria = body.criteria;
    return { model, state: body.state, questions: { answer } };
  }
  const { size, n, image, 'image[]': many, mask, response_format, ...options } = body;
  if (mask || Number(n ?? 1) !== 1) throw Error('Expected a single output and no mask');
  const result = { ...options, model, ...(size && size !== 'auto' && { image_size: size }) };
  if (protocol === 'openai.images.edits') {
    if (image && many) throw Error('Duplicate image fields');
    const files = [].concat(image ?? many ?? []);
    if (!files.length || files.length > 3) throw Error('Expected 1 to 3 images');
    files.forEach((file, i) => {
      if (!file.mediaType?.startsWith('image/') || !file.data) throw Error('Expected an image');
      result[i ? 'image' + (i + 1) : 'image'] = 'data:' + file.mediaType + ';base64,' + file.data;
    });
  } else if (image) result.image = image;
  return result;
};
globalThis.response = function ({ protocol, operation, body, taskId }) {
  if (protocol === 'video.generations') {
    if (operation === 'create') return { body: { id: body.requestId, status: 'queued' } };
    const status = {
      Succeed: 'succeeded',
      InQueue: 'queued',
      InProgress: 'running',
      Failed: 'failed'
    }[body.status];
    if (!status || (body.requestId && body.requestId !== taskId))
      throw Error('Invalid video status');
    return {
      body: {
        id: taskId,
        status,
        ...(status === 'succeeded' && { url: body.results.videos[0].url })
      }
    };
  }
  if (operation === 'model.siliconflow.completion')
    return { body: { text: body.choices[0].text }, ...(body.usage && { usage: body.usage }) };
  if (protocol === 'model.extension') {
    const answer = body.answers.answer;
    return {
      body:
        operation === 'model.siliconflow.choice'
          ? { choice: answer.choice }
          : { score: operation === 'model.siliconflow.score' ? answer.score : answer.noul },
      ...(body.usage && {
        usage: {
          prompt_tokens: body.usage.input_tokens,
          completion_tokens: body.usage.output_tokens
        }
      })
    };
  }
  if (
    !body.images?.length ||
    body.images.some((entry) => typeof entry.url !== 'string' || !entry.url.startsWith('https://'))
  )
    throw Error('No generated image');
  return { body: { data: body.images.map(({ url }) => ({ url })) } };
};
