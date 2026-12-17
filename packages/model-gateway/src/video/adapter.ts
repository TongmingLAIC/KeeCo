import {
  connectionModelServiceRoute,
  modelServiceBinding
} from '@keeco/contracts/omniroute/model-service-setup';
import { parseVideoObservation, videoTaskPath, type VideoInput } from '@keeco/model-adapters';
import { modelAdapterSource } from '@keeco/model-adapters/model-services/compile';
import { runModelAdapter } from '@keeco/model-adapters/providers/adapter-sandbox';
import type { AuthorizedNativeBinding } from '../native-binding.js';
import { VideoJobError } from './types.js';

export function videoAdapter(binding: AuthorizedNativeBinding) {
  const { provider, route } = binding;
  if (route.protocol !== 'video.generations') return;
  const registered = connectionModelServiceRoute(provider, route.protocol);
  const source = registered && modelAdapterSource(registered);
  if (
    !provider.modelService?.digest ||
    modelServiceBinding(provider)?.state !== 'registered' ||
    !source ||
    !registered?.adapter?.video ||
    registered.operations['model.video.generate'] !== '1.0.0'
  )
    throw new VideoJobError('video_adapter_unavailable', 503);
  const { path, video, authentication, headers } = registered.adapter;
  const context = { model: route.upstreamModelId, protocol: route.protocol };
  return {
    authentication,
    headers,
    contentRedirect: video.contentSuffix === 'content',
    canCancel: !!video.cancelPath,
    taskRequest(operation: 'status' | 'cancel' | 'content' | 'file', taskId: string) {
      const prefix = video[`${operation}Path`];
      if (!prefix) throw new VideoJobError('video_operation_unsupported', 422);
      const path = videoTaskPath(route.protocol, taskId, prefix);
      if (operation === 'content' && video.contentSuffix === 'content')
        return { path: path + '/content', query: { index: '0' } };
      const query = operation === 'file' ? 'file_id' : operation === 'status' && video.statusQuery;
      if (query) return { path: prefix, query: { [query]: taskId } };
      if (operation === 'status' && video.statusMethod === 'POST' && video.statusField)
        return { path: prefix, body: { [video.statusField]: taskId } };
      return { path };
    },
    async submit(input: VideoInput) {
      const body = await runModelAdapter(source, 'request', {
        ...context,
        operation: 'create',
        body: { ...input, model: context.model }
      });
      return { path, body };
    },
    async observe(
      operation: 'create' | 'status' | 'cancel',
      taskId: string | undefined,
      status: number,
      body: unknown
    ) {
      const converted = await runModelAdapter(source, 'response', {
        ...context,
        operation,
        ...(taskId && { taskId }),
        status,
        body
      });
      const observation = parseVideoObservation(
        route.protocol,
        converted.body,
        taskId,
        video.filePath ? { contentPath: video.filePath } : video
      );
      // A script may select an upstream link, never construct an outbound destination.
      const result = observation.result;
      if (
        (result?.kind === 'public-url' && !containsValue(body, result.url)) ||
        (observation.lastFrameUrl && !containsValue(body, observation.lastFrameUrl))
      )
        throw new VideoJobError('video_invalid_result', 502);
      if (result?.kind === 'provider-content' && video.filePath) {
        const fileId = (converted.body as Record<string, unknown>).file_id;
        if (typeof fileId !== 'string' || !containsValue(body, fileId))
          throw new VideoJobError('video_invalid_file', 502);
        videoTaskPath(route.protocol, fileId, video.filePath);
        return { ...observation, fileId };
      }
      return observation;
    },
    async downloadUrl(taskId: string, fileId: string, status: number, body: unknown) {
      const converted = await runModelAdapter(source, 'response', {
        ...context,
        operation: 'file',
        taskId,
        fileId,
        status,
        body
      });
      const url = (converted.body as Record<string, unknown> | null)?.url;
      const { result } = parseVideoObservation(
        route.protocol,
        { id: taskId, status: 'succeeded', url },
        taskId
      );
      if (result?.kind !== 'public-url' || !containsValue(body, result.url))
        throw new VideoJobError('video_invalid_result', 502);
      return result.url;
    }
  };
}

function containsValue(body: unknown, expected: string) {
  const pending = [body];
  while (pending.length) {
    const value = pending.pop();
    if (value === expected) return true;
    if (value && typeof value === 'object')
      for (const entry of Object.values(value)) pending.push(entry);
  }
  return false;
}
