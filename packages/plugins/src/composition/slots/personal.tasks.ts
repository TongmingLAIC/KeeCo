import type { RunRecord } from '@keeco/agent-runtime';
import type {
  ApplicationInvocation,
  MeetingActionPosition,
  MeetingActionSelection,
  MeetingDigest,
  NativeToolDispatchReference,
  PlanReadDispatchReference,
  PersonalTodo,
  PersonalTodoPage,
  Principal
} from '@keeco/contracts';
import type { HostRoute, RouteError } from '@keeco/contracts/host-route';
import type { Context, Plugin } from '@keeco/cordis';
import type { Call } from '@keeco/kernel-api';
import type { ShippedPlugin } from '@keeco/plugin-platform/kernel';
import type { Pool } from 'pg';
import type {
  PersonalTasks,
  SharedTasks,
  PersonalTodoRouteContext,
  TodoAdmission
} from '../../libraries/tasks.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { PluginRegistration } from '../mount.js';
import type { NotificationDelivery, NotificationSink } from './notification.delivery.js';

export interface TaskProvider {
  release: ShippedPlugin;
  /** Runs on the kernel's capabilities. `service` serves the other plugins that use to-dos. */
  local(host: {
    enter<T>(
      invocation: Exclude<ApplicationInvocation, { kind: 'agent' }>,
      permission: string,
      work: (call: Call) => Promise<T>
    ): Promise<T>;
    meetingAction<T>(
      principal: Principal,
      selection: MeetingActionSelection,
      consume: (
        point: MeetingDigest['actions'][number],
        origin: MeetingActionPosition
      ) => Promise<T>
    ): Promise<T>;
  }): { plugin: Plugin.Object; service: PersonalTasks };
  web(pool: Pool, admit: TodoAdmission): PersonalTasks;
  shared(
    pool: Pool,
    sink?: NotificationSink & Partial<Pick<NotificationDelivery, 'markRead'>>
  ): SharedTasks;
  worker(
    parent: Context,
    owner: { service: PersonalTasks; tools: readonly BuiltinToolContribution[] }
  ): { scope: Context; registration: PluginRegistration; current: () => PersonalTasks | undefined };
  tools(
    resolve: () => PersonalTasks | undefined,
    authorize: (
      run: RunRecord,
      capability: string,
      input: Record<string, unknown>,
      dispatch: NativeToolDispatchReference | PlanReadDispatchReference
    ) => Promise<{
      ownerId: string;
      invocation: Extract<ApplicationInvocation, { kind: 'agent' }>;
    }>,
    destination: string
  ): BuiltinToolContribution[];
  watch(tick: () => Promise<void>, error: (error: unknown) => void): () => Promise<void>;
  deliver(port: {
    list(cursor?: string): Promise<PersonalTodoPage>;
    deliver(todo: PersonalTodo, key: string): Promise<void>;
  }): Promise<void>;
  routes: readonly HostRoute<PersonalTodoRouteContext>[];
  invalid(): RouteError;
  refusal(error: unknown): RouteError | null;
}
