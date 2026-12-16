function imageUrl(file) {
  const type = file.mediaType ?? file.media_type;
  if (!type?.startsWith('image/') || !file.data) throw Error('Expected an image');
  return 'data:' + type + ';base64,' + file.data;
}

globalThis.request = function ({ protocol, operation, model, body }) {
  if (protocol === 'video.generations') {
    const content = [{ type: 'text', text: body.prompt }];
    if (body.image)
      content.push({
        type: 'image_url',
        role: 'first_frame',
        image_url: { url: imageUrl(body.image) }
      });
    if (body.lastFrame)
      content.push({
        type: 'image_url',
        role: 'last_frame',
        image_url: { url: imageUrl(body.lastFrame) }
      });
    const [w, h] = body.size.split('x').map(Number);
    const parameters = { duration: body.seconds };
    if (/^Wan2\.[0-6]-T2V/.test(model)) parameters.size = body.size.replace('x', '*');
    else {
      parameters.resolution =
        Math.min(w, h) >= 1080 ? '1080P' : Math.min(w, h) >= 720 ? '720P' : '480P';
      if (/^(Wan2\.7-T2V|happyhorse-1\.0-t2v)/i.test(model))
        parameters.ratio = w === h ? '1:1' : w > h ? '16:9' : '9:16';
    }
    return { model, content, parameters, ...(body.returnLastFrame && { return_last_frame: true }) };
  }
  if (protocol === 'openai.images.generations' || protocol === 'openai.images.edits') {
    const input = {
      prompt: body.prompt,
      ...(body.negative_prompt && { negative_prompt: body.negative_prompt })
    };
    if (body.mask || Number(body.n ?? 1) !== 1) throw Error('Expected a single output and no mask');
    if (protocol === 'openai.images.edits') {
      const files = [].concat(body.image ?? body['image[]'] ?? []);
      if (!files.length || files.length > 3 || (body.image && body['image[]']))
        throw Error('Expected 1 to 3 images');
      input.images = files.map(imageUrl);
    }
    return {
      model,
      input,
      parameters: {
        ...(body.size && body.size !== 'auto' && { size: body.size.replace('x', '*') }),
        ...(body.seed != null && { seed: Number(body.seed) }),
        ...(typeof body.prompt_extend === 'boolean' && { prompt_extend: body.prompt_extend }),
        ...(typeof body.watermark === 'boolean' && { watermark: body.watermark })
      }
    };
  }
  if (protocol === 'openai.audio.speech') {
    const format = body.response_format ?? 'mp3';
    if (!['wav', 'mp3'].includes(format)) throw Error('Expected WAV or MP3');
    return {
      text: [body.input],
      synthesis_param: {
        model,
        voice: body.voice ?? 'longjiqi',
        format: format === 'wav' ? 'WAV_16000HZ_MONO_16BIT' : 'MP3_16000HZ_MONO_128KBPS',
        ...(body.speed != null && { speechRate: body.speed })
      }
    };
  }
  if (protocol === 'openai.audio.transcriptions')
    return {
      audio_file: body.file,
      ...(model === 'Fun-ASR' && { data: JSON.stringify({ speech_recognition_param: { model } }) })
    };
  if (operation === 'model.sophnet.happywan') {
    if (!['happywan', 'happywan-prime'].includes(model)) throw Error('Expected a HappyWan model');
    const { prompt, negative_prompt, media = [], ...parameters } = body;
    const limits = {
      first_frame: 1,
      last_frame: 1,
      reference_image: 50,
      reference_video: 10,
      reference_audio: 10
    };
    for (const asset of media) {
      if (!/^https:\/\//i.test(asset.url) || --limits[asset.type] < 0)
        throw Error('Invalid video reference');
    }
    const frames = media.some((row) => row.type.endsWith('_frame'));
    const references = media.some((row) => row.type.startsWith('reference_'));
    const mode = parameters.reference_task_type ?? (references ? 'reference' : 'auto');
    if (
      (frames && references) ||
      (frames && mode !== 'auto') ||
      (mode === 'reference' && !references) ||
      [0, 1].includes(parameters.duration)
    )
      throw Error('Invalid video options');
    if (mode === 'edit' || mode === 'extend') {
      if (
        !media.some((row) => row.type === 'reference_video') ||
        (parameters.ratio && parameters.ratio !== 'adaptive')
      )
        throw Error('Expected a source video');
      parameters.ratio = 'adaptive';
      if (mode === 'edit') {
        if (parameters.duration != null && parameters.duration !== -1)
          throw Error('Expected source video duration');
        parameters.duration = -1;
      }
    }
    return {
      model,
      input: {
        prompt,
        ...(negative_prompt && { negative_prompt }),
        ...(media.length && { media })
      },
      parameters: { ...parameters, reference_task_type: mode }
    };
  }
  if (operation === 'model.sophnet.embed') {
    const { image, input_images, ...args } = body;
    const images = [...(input_images ?? [])];
    if (image) {
      imageUrl(image);
      images.push(image.data);
    }
    if ((images.length || body.normalized !== undefined) && body.model !== 'clip-embeddings')
      throw Error('CLIP model required');
    if (body.model === 'bge-m3' && body.dimensions !== 1024)
      throw Error('Expected 1024 dimensions');
    if (
      body.model === 'text-embeddings' &&
      ![64, 128, 256, 512, 768, 1024].includes(body.dimensions)
    )
      throw Error('Invalid dimensions');
    return { ...args, ...(images.length && { input_images: images }) };
  }
  if (operation === 'model.sophnet.ocr') {
    const { image, ...settings } = body;
    return { model, type: 'image_url', image_url: { url: imageUrl(image) }, ...settings };
  }
  if (operation === 'model.sophnet.parse') {
    const ext = {
      'application/pdf': 'pdf',
      'application/msword': 'doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      'text/plain': 'txt'
    }[body.file.mediaType];
    if (!ext && !body.file.name) throw Error('Expected a supported document');
    return { file: { name: 'document.' + ext, ...body.file } };
  }
  if (operation === 'model.sophnet.asr' && /^https:\/\//i.test(body.audio_url)) return body;
  throw Error('Unsupported SophNet request');
};

globalThis.response = function ({ protocol, operation, body, pending }) {
  if (protocol === 'video.generations') {
    if (body.status !== 0) throw Error('SophNet video task failed');
    const task = body.result;
    if (operation === 'create') return { body: { id: task.task_id, status: 'queued' } };
    if (operation === 'cancel') {
      if (task.success !== true) throw Error('Cannot cancel video');
      return { body: { id: task.task_id, status: 'cancelled' } };
    }
    return {
      body: {
        id: task.id,
        status: task.status,
        ...(task.content?.video_url && { url: task.content.video_url }),
        ...(task.content?.last_frame_url && { last_frame_url: task.content.last_frame_url }),
        ...(task.usage && {
          usage: {
            ...(task.usage.duration != null && { video_seconds: task.usage.duration }),
            ...(task.usage.completion_tokens != null && {
              completion_tokens: task.usage.completion_tokens
            })
          }
        })
      }
    };
  }
  if (protocol === 'openai.images.generations' || protocol === 'openai.images.edits') {
    const { taskStatus, taskId, results } = body.output;
    if (pending && taskId && taskId !== pending.id) throw Error('Image task mismatch');
    if (['PENDING', 'RUNNING'].includes(taskStatus))
      return { pending: { id: taskId ?? pending.id } };
    if (
      taskStatus !== 'SUCCEEDED' ||
      !results?.length ||
      results.some((row) => !row.url?.startsWith('https://'))
    )
      throw Error('Image task failed');
    return { body: { data: results.map(({ url }) => ({ url })) } };
  }
  if (protocol === 'openai.audio.transcriptions') {
    const id = body.taskId ?? body.task_id;
    const status = body.status?.toUpperCase();
    if (pending && id && id !== pending.id) throw Error('Transcription task mismatch');
    if ((!pending && !status) || ['WAITING', 'DOING', 'PENDING', 'RUNNING'].includes(status))
      return { pending: { id: id ?? pending.id } };
    if (!['SUCCEEDED', 'SUCCESS'].includes(status)) throw Error('Transcription failed');
    const text =
      body.result ??
      body.results.flatMap((row) => row.transcripts.map((segment) => segment.text)).join('\n');
    if (typeof text !== 'string') throw Error('Invalid transcript');
    return {
      body: { text, ...(body.audio_duration != null && { duration: body.audio_duration }) }
    };
  }
  if (operation === 'model.sophnet.asr')
    return {
      body: {
        text: body.result,
        ...(body.audio_duration != null && { seconds: body.audio_duration })
      }
    };
  if (operation === 'model.sophnet.happywan') {
    const { task_id, task_status, video_url } = body.output;
    if (pending && task_id !== pending.id) throw Error('Unexpected video task');
    if (['PENDING', 'RUNNING'].includes(task_status)) return { pending: { id: task_id } };
    if (task_status !== 'SUCCEEDED' || !video_url?.startsWith('https://'))
      throw Error('Video task failed');
    return { body: { url: video_url } };
  }
  if (operation === 'model.sophnet.parse') return { body: { markdown: body.data } };
  if (operation === 'model.sophnet.ocr' && body.status === 0)
    return {
      body: {
        paragraphs: body.result.map(({ label, texts, position }) => ({
          text: texts,
          ...(label && { label }),
          ...(position && {
            position: typeof position === 'string' ? position.split(',').map(Number) : position
          })
        }))
      }
    };
  if (operation === 'model.sophnet.embed')
    return {
      body: { vectors: body.data.map((entry) => entry.embedding) },
      ...(body.usage && {
        usage: { prompt_tokens: body.usage.prompt_tokens, completion_tokens: 0 }
      })
    };
  throw Error('Invalid SophNet response');
};
globalThis.poll = function ({ pending }) {
  return { id: pending.id };
};
