import type { AppConfig } from '@keeco/config';
import type { HostNetworkResolver, SystemCalendarEvent } from '@keeco/contracts';
import type { Context } from '@keeco/cordis';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { LocalActor } from '@keeco/plugin-platform/composition/portable';
import type { PluginRegistration } from '../mount.js';
import type { PeerAdvertisementPort } from '@keeco/connections';
import type { PeerTrustStore } from '@keeco/identity';
import type { DeviceAuthorizationFlowDeps } from '@keeco/identity/portable';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Trusted connector options are declared by each contributor.
export interface PersonalConnectionOptions {}

export interface PersonalCalendarPort {
  status(
    accountId: string
  ): Promise<{ connections: { id: string; label: string; status: string }[] }>;
  calendars(
    accountId: string,
    connectionId: string
  ): Promise<{ calendars: { id: string; title: string }[] }>;
  read(
    accountId: string,
    connectionId: string,
    calendarId: string,
    from: string,
    to: string
  ): Promise<{ events: SystemCalendarEvent[]; cancelledIds: string[] }>;
  assertConnection(accountId: string, connectionId: string): Promise<void>;
}

export interface PersonalCalendars {
  calendar?: PersonalCalendarPort;
  cli?: PersonalCalendarPort & { readonly calendarId: string };
}

export interface PersonalConnection {
  links?(host: {
    authorization: DeviceAuthorizationFlowDeps;
    peer?: { trust(): Promise<PeerTrustStore>; publisher?: PeerAdvertisementPort };
  }): Promise<PluginRegistration>;
  registration?(host: {
    platform: 'desktop' | 'mobile';
    controls?: import('@keeco/plugin-platform/composition/portable').RuntimePluginControls | null;
    directory: string;
    localOrigin: string;
    actor(): Promise<LocalActor | null>;
    option<K extends keyof PersonalConnectionOptions>(key: K): PersonalConnectionOptions[K];
    configuration<K extends keyof AppConfig>(key: K): AppConfig[K];
    resolveSystemProxy?: HostNetworkResolver;
  }): PluginRegistration | undefined;
  calendars?(context: Context): PersonalCalendars | undefined;
  routes?(
    app: FastifyInstance,
    context: Context,
    account: (request: FastifyRequest) => string | undefined,
    activate?: (request: FastifyRequest) => Promise<boolean>
  ): void;
  id: string;
  aliases?: readonly string[];
  presentation?(source: (revision: string) => Promise<string | undefined>): Promise<{
    localAccounts?: boolean;
    calendarSource?: string;
  }>;
}
