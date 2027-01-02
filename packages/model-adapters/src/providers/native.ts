import { lookupProtocol, type ProtocolDescriptor } from './catalog.js';
import { ProviderHttpError } from './errors.js';
import { planProtocolExecution, type ProtocolPlan } from './plan.js';

export interface NativeInvocation {
  protocol: string;
  operation: string;
  path: string;
  billable: boolean;
  body: Record<string, unknown>;
  plan: ProtocolPlan;
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ProviderHttpError('provider_invalid_response', 0, '模型协议请求体必须是 JSON 对象');
  return body as Record<string, unknown>;
}

function operationOf(descriptor: ProtocolDescriptor, name: string) {
  const operation = descriptor.operations.find((item) => item.name === name);
  if (!operation)
    throw new ProviderHttpError(
      'provider_unsupported_protocol',
      0,
      `模型协议 ${descriptor.id} 未提供操作 ${name}`
    );
  return operation;
}

/**
 * Prepare a native MaaS/Coding Agent request: rewrite only the platform model
 * id. Messages, content parts, reasoning, tools and vendor extensions stay
 * byte-equivalent at the JSON object layer (shallow copy).
 */
export function prepareNativeInvocation(input: {
  protocol: string;
  upstreamProtocol?: string;
  operation?: string;
  body: unknown;
  model: string;
  client?: string;
}): NativeInvocation {
  const protocol = input.protocol.trim().toLowerCase();
  const descriptor = lookupProtocol(protocol);
  if (!descriptor)
    throw new ProviderHttpError('provider_unsupported_protocol', 0, `不支持的模型协议 ${protocol}`);
  const plan = planProtocolExecution({
    ingressProtocol: protocol,
    upstreamProtocol: input.upstreamProtocol ?? protocol,
    body: input.body,
    ...(input.client ? { client: input.client } : {})
  });
  if (plan.mode !== 'native')
    throw new ProviderHttpError('provider_native_required', 0, `模型协议 ${protocol} 需要原生直通`);
  const operation = operationOf(descriptor, input.operation ?? 'inference');
  const original = asObject(input.body);
  const body: Record<string, unknown> = { ...original };
  if (protocol !== 'gemini.generate_content') body['model'] = input.model;
  return {
    protocol,
    operation: operation.name,
    path: operation.path,
    billable: operation.billable,
    body,
    plan
  };
}

export function preservedNativeFields(
  original: Record<string, unknown>,
  prepared: Record<string, unknown>
): string[] {
  return Object.keys(original).filter((key) => key !== 'model' && prepared[key] === original[key]);
}
