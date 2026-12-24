import { newEntityId } from '@keeco/ids';
import {
  browserIntegration,
  type BrowserToolContext
} from '@keeco/plugins/composition/libraries/browser-integration';
import {
  computerIntegration,
  type ComputerToolContext
} from '@keeco/plugins/composition/libraries/computer-integration';
import type { BrowserUseService } from '@keeco/browser-use';
import type { ComputerUseService } from '@keeco/computer-use';
import type { AuthoringExecutionPort, AuthoringToolSession } from './authoring-execution.js';

type IsolatedInteraction = {
  isolated: true;
  /** Must close all processes, stores, profiles and temporary attachments. */
  close(): Promise<void>;
} & (
  | {
      family: 'browser';
      service: BrowserUseService;
      context: BrowserToolContext;
      defaultUrl?: string;
    }
  | {
      family: 'computer';
      service: ComputerUseService;
      context: ComputerToolContext;
      appRef: string;
    }
);

/** Bridge to the existing interaction core. The composition must allocate a
 * private test surface, including an owned native window on the local computer. */
export function createAuthoringInteractionExecution(options: {
  family: 'browser' | 'computer';
  tools?: readonly string[];
  ready(): Promise<boolean>;
  authorize: AuthoringExecutionPort['validate'];
  open(input: Parameters<AuthoringExecutionPort['open']>[0]): Promise<IsolatedInteraction>;
}): AuthoringExecutionPort {
  const integration = options.family === 'browser' ? browserIntegration : computerIntegration;
  const definitions = (integration?.tools ?? [])
    .filter((tool) => !options.tools || options.tools.includes(tool.id))
    .map((tool) => {
      const schema = structuredClone(tool.schema);
      // Authority and operation identities belong to the trusted host.
      const properties = schema['properties'] as Record<string, unknown>;
      delete properties['invocationId'];
      delete properties['attachRef'];
      delete properties['providerId'];
      const mode = options.family === 'computer' ? 'ax' : 'dom';
      if (properties['modes'])
        properties['modes'] = {
          type: 'array',
          items: { type: 'string', enum: [mode] },
          minItems: 1,
          maxItems: 1
        };
      if (options.family === 'computer') {
        delete properties['appRef'];
        const action = properties['action'] as
          { oneOf?: Array<{ properties: { kind: { enum: string[] } } }> } | undefined;
        if (action?.oneOf)
          action.oneOf = action.oneOf.filter((entry) =>
            ['activate', 'set_text', 'select', 'scroll'].includes(entry.properties.kind.enum[0]!)
          );
      }
      if (Array.isArray(schema['required']))
        schema['required'] = schema['required'].filter((key) => key !== 'invocationId');
      if (options.family === 'browser') {
        const action = properties['action'] as
          { oneOf?: Array<{ properties: { kind: { enum: string[] } } }> } | undefined;
        if (action?.oneOf)
          action.oneOf = action.oneOf.filter(
            (entry) => !['pointer', 'drag'].includes(entry.properties.kind.enum[0]!)
          );
      }
      const computerDescriptions: Record<string, string> = {
        'computer.open':
          '打开宿主创建的本机专用测试窗口，返回 AX 观察；无需 appRef，不观察整个桌面。',
        'computer.observe':
          '读取专用测试窗口的 AX 树，返回 observationId、revision 和节点引用；每次动作后重新观察。',
        'computer.act':
          '在专用窗口执行 activate、set_text、select 或 scroll；target 完整引用最近观察的节点。',
        'computer.close': '停止并清理本样例的专用窗口，返回实际清理结果。'
      };
      return {
        id: tool.id,
        description:
          computerDescriptions[tool.id] ?? `临时页面测试（仅 DOM 观察）：${tool.description}`,
        inputSchema: schema
      };
    });
  const validate: AuthoringExecutionPort['validate'] = async (actor, policy) => {
    await options.authorize(actor, policy);
    if (policy.tools.some((id) => !definitions.some((tool) => tool.id === id)))
      throw new Error('authoring_tool_unavailable');
    if (!integration || !(await options.ready()))
      throw new Error(`authoring_${options.family}_isolation_unavailable`);
  };
  return {
    validate,
    async catalog(actor) {
      await options.authorize(actor, {
        tools: definitions.map((tool) => tool.id),
        maxToolCalls: 24
      });
      const ready = integration && (await options.ready());
      return {
        tools: ready ? definitions : [],
        limitations: ready
          ? []
          : [`${options.family} 的隔离测试执行器不可用；不接管日常桌面或浏览器。`]
      };
    },
    async open(input) {
      await validate(input.actor, input.policy);
      const lane = await options.open(input);
      let resourceId: string | undefined;
      const invocations = new Map<string, string>();
      let nativeObservation: { id: unknown; revision: unknown; refs: Set<string> } | undefined;
      let closed = false;
      try {
        if (lane.isolated !== true || lane.family !== options.family)
          throw new Error('authoring_isolation_required');
        const access =
          lane.family === 'browser'
            ? browserIntegration?.bind(lane.service)
            : computerIntegration?.bind(lane.service);
        if (!access) throw new Error('authoring_tool_unavailable');
        const session: AuthoringToolSession = {
          id: newEntityId(),
          tools: definitions.filter((tool) => input.policy.tools.includes(tool.id)),
          async invoke(tool: string, args: unknown, callId: string, signal: AbortSignal) {
            signal.throwIfAborted();
            if (closed) throw new Error('authoring_environment_closed');
            await validate(input.actor, input.policy);
            if (
              !input.policy.tools.includes(tool) ||
              !args ||
              typeof args !== 'object' ||
              Array.isArray(args)
            )
              throw new Error('authoring_tool_not_authorized');
            const values = { ...args } as Record<string, unknown>;
            if (
              ['attachRef', 'providerId', 'resourceId', 'invocationId'].some((key) => key in values)
            )
              throw new Error('authoring_host_context_required');
            if (lane.family === 'computer') {
              if ('appRef' in values) throw new Error('authoring_host_context_required');
              if (tool === 'computer.open') values['appRef'] = lane.appRef;
              if (tool === 'computer.open' || tool === 'computer.observe') {
                if (
                  values['modes'] !== undefined &&
                  (!Array.isArray(values['modes']) ||
                    values['modes'].length !== 1 ||
                    values['modes'][0] !== 'ax')
                )
                  throw new Error('authoring_observation_unavailable');
                values['modes'] = ['ax'];
              }
              if (
                tool === 'computer.act' &&
                !['activate', 'set_text', 'select', 'scroll'].includes(
                  String((values['action'] as Record<string, unknown> | undefined)?.['kind'])
                )
              )
                throw new Error('authoring_action_unavailable');
              if (tool === 'computer.act') {
                const target = (values['action'] as { target?: Record<string, unknown> }).target;
                if (
                  !target ||
                  target['observationId'] !== nativeObservation?.id ||
                  target['revision'] !== nativeObservation?.revision ||
                  !nativeObservation?.refs.has(String(target['targetRef']))
                )
                  throw new Error('authoring_target_out_of_scope');
              }
            }
            if (tool.endsWith('.open') && resourceId)
              throw new Error('authoring_resource_already_open');
            if (
              lane.family === 'browser' &&
              (tool === 'browser.open' || tool === 'browser.observe')
            ) {
              if (
                values['modes'] !== undefined &&
                (!Array.isArray(values['modes']) ||
                  values['modes'].length !== 1 ||
                  values['modes'][0] !== 'dom')
              )
                throw new Error('authoring_observation_unavailable');
              values['modes'] = ['dom'];
            }
            if (
              lane.family === 'browser' &&
              tool === 'browser.open' &&
              values['url'] === undefined &&
              lane.defaultUrl
            )
              values['url'] = lane.defaultUrl;
            if (tool.endsWith('.act')) {
              if (!invocations.has(callId)) invocations.set(callId, newEntityId());
              values['invocationId'] = invocations.get(callId)!;
            }
            const result = await access(tool, values, {
              ...lane.context,
              ...(resourceId ? { resourceId } : {})
            });
            if (lane.family === 'computer') {
              if (tool === 'computer.act') nativeObservation = undefined;
              const observation = (result['observation'] ?? result) as Record<string, unknown>;
              if (Array.isArray(observation['parts'])) {
                const refs = new Set<string>();
                for (const part of observation['parts'] as Array<{
                  mode: string;
                  nodes?: Array<Record<string, unknown>>;
                }>) {
                  // The macOS AX snapshot also includes the application menu
                  // bar (Apple menu / recent documents). Only descendants of
                  // the owned window are disclosed or admitted for action.
                  const nodes = part.nodes ?? [];
                  const owned = new Set(
                    nodes
                      .filter((node) => node['axRole'] === 'AXWindow')
                      .map((node) => String(node['ref']))
                  );
                  for (let changed = true; changed;) {
                    changed = false;
                    for (const node of nodes)
                      if (owned.has(String(node['parentRef'])) && !owned.has(String(node['ref']))) {
                        owned.add(String(node['ref']));
                        changed = true;
                      }
                  }
                  part.nodes = nodes.filter((node) => owned.has(String(node['ref'])));
                  for (const ref of owned) refs.add(ref);
                }
                nativeObservation = {
                  id: observation['observationId'],
                  revision: observation['revision'],
                  refs
                };
              }
            }
            if (result['opened'] === true && typeof result['resourceId'] === 'string')
              resourceId = result['resourceId'];
            if (tool.endsWith('.close') && result['closed'] === true) resourceId = undefined;
            signal.throwIfAborted();
            return tool === 'browser.observe' && resourceId ? { ...result, resourceId } : result;
          },
          async close() {
            if (closed) return;
            closed = true;
            const errors: unknown[] = [];
            try {
              if (resourceId) {
                const result = await lane.service.stop({
                  resourceId,
                  reason: 'authoring-test-complete'
                });
                if ('error' in result || result.close?.closed === false)
                  throw new Error(`authoring_interaction_cleanup_failed:${JSON.stringify(result)}`);
              }
            } catch (error) {
              errors.push(error);
            }
            try {
              await lane.close();
            } catch (error) {
              errors.push(error);
            }
            if (errors.length)
              throw new AggregateError(errors, 'authoring_interaction_cleanup_failed');
          }
        };
        return session;
      } catch (error) {
        await lane.close();
        throw error;
      }
    }
  };
}
