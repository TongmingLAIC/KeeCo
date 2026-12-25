import type { Context } from '@keeco/cordis';
import type { AgentContextService } from '@keeco/agent-context';
import type { ContextPolicyService } from '@keeco/harness';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { Composition } from '../mount.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { ToolDecisionPolicy } from '@keeco/harness/runtime/tools';
import type { AccountConnections, OutboundCredentialPort } from '@keeco/identity/portable';
import type { MobileEntries, MobileOwner } from './mobile.host.js';
import type { TrustedRouteMount } from '@keeco/plugin-platform/composition/portable';

export interface MobileDeviceDiscovery {
  instructions: string;
  explicit(prompt: string, tool: string, name: unknown): boolean;
  plan(prompt: string): {
    request: string;
    localSchedule: boolean;
    rankText: string;
    preferred: ReadonlySet<string>;
    accepts(name: string): boolean;
    requestsRead(name: string, input: Record<string, unknown>, now: number): boolean;
    candidates(names: readonly { name: string }[]): (name: string) => boolean;
    search(
      query: string,
      accepts: (name: string) => boolean,
      available?: (name: string) => boolean
    ): string;
  };
}

export interface MobileRuntime {
  deviceDiscovery?: MobileDeviceDiscovery;
  toolPolicy?: ToolDecisionPolicy;
  open?(host: MobileRuntimeHost): Promise<MobileRuntimeService>;
  modelEntries?(input: {
    payload: TrustedRouteMount<unknown>['payload'];
    failure: TrustedRouteMount<unknown>['failure'];
    resolveOwner(): Promise<MobileOwner | null>;
    modelAvailable(): Promise<boolean>;
  }): MobileEntries;
  resourceEntries?(input: {
    resolveOwner(): Promise<MobileOwner | null>;
    unauthenticated(): Error;
    services(): {
      links: Pick<AccountConnections, 'list' | 'finish'>;
      credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
    };
  }): MobileEntries;
}

export interface MobileRuntimeHost {
  composition: Pick<Composition, 'mount'>;
  driver: SqliteDriverPort;
  resolveCurrent(): Promise<MobileOwner | null>;
  createAsyncContext<T>(): {
    getStore(): T | undefined;
    run<R>(value: T, operation: () => R): R;
  };
  selection?(): Pick<ContextPolicyService, 'select'> | undefined;
}

export interface MobileGeneration {
  context: Context;
  composer: AgentContextService;
}

export interface MobileRuntimeService {
  entries: MobileEntries;
  tools?: readonly BuiltinToolContribution[];
  install?(generation: MobileGeneration): Promise<void>;
  authorizeResultTransfer?(entry: string, payload: unknown): Promise<null | (() => Promise<void>)>;
}
