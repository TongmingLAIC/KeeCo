globalThis.request = function ({ model, body }) {
  return {
    engine: model,
    text: body.prompt,
    duration: body.seconds,
    dimensions: body.size,
    ...(body.image && { first: body.image }),
    ...(body.lastFrame && { last: body.lastFrame }),
    preview: body.returnLastFrame === true
  };
};

globalThis.response = function ({ body }) {
  const states = {
    pending: 'running',
    ready: 'succeeded',
    stopped: 'cancelled',
    rejected: 'failed'
  };
  return {
    body: {
      id: body.job,
      status: states[body.state],
      ...(body.percent != null && { progress: body.percent }),
      ...(body.clip && { url: body.clip }),
      ...(body.preview && { last_frame_url: body.preview }),
      ...(body.seconds != null && { usage: { video_seconds: body.seconds } })
    }
  };
};
