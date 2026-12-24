import { isDeepStrictEqual } from 'node:util';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import type { ApplicationInvocation } from '@keeco/contracts';
import {
  createInstalledAgendaCalendars,
  type InstalledAgendaCalendarsOptions,
  type InstalledAgendaSource
} from './installed-agenda-calendars.js';
import type {
  ExternalAppContainerUse,
  ExternalAppContainerData,
  InstalledCalendarSelection,
  ExternalAppContainers
} from './plugin-resource-external-containers.js';

export interface AppStoreAgendaCalendarsOptions {
  containers(): ExternalAppContainers | undefined;
  /** Original sealed Run references for agents; current admitted references for
   * a new human/background invocation. Never accept a caller-supplied pin. */
  uses(
    invocation: ApplicationInvocation,
    ownerId: string
  ): Promise<readonly ExternalAppContainerUse[]>;
  /** Original invocation, domain and exact calendar authority, including final
   * SQL predicates. Selection metadata itself is not a permission. */
  withSourceAuthority<T>(
    invocation: ApplicationInvocation,
    source: InstalledAgendaSource,
    task: () => Promise<T>
  ): Promise<T>;
  /** Original governed provider dispatcher, including per-page revalidation. */
  read: InstalledAgendaCalendarsOptions['read'];
  write?: InstalledAgendaCalendarsOptions['write'];
  coordinate: InstalledAgendaCalendarsOptions['coordinate'];
}

/** Composes the existing domain consumer with the original installation and
 * encrypted container authorities. It does not prepare a host or grant access. */
export function createAppStoreAgendaCalendars(options: AppStoreAgendaCalendarsOptions) {
  type Entry = { use: ExternalAppContainerUse; source: InstalledCalendarSelection };
  type Snapshot = {
    ownerId: string;
    containers: ExternalAppContainers;
    entries: Entry[];
    uses: readonly ExternalAppContainerUse[];
    verify(): void;
  };
  // Request-local references only. Every use revalidates the original authorities;
  // no positive permission or plaintext is cached here.
  const snapshots = new WeakMap<ApplicationInvocation, Promise<Snapshot>>();
  const denied = () => new AppStoreError('app_store_forbidden');
  const invocationData = (invocation: ApplicationInvocation) =>
    invocation.kind === 'agent'
      ? { kind: invocation.kind, principal: invocation.principal, context: invocation.context }
      : { kind: invocation.kind, principal: invocation.principal };
  async function snapshot(invocation: ApplicationInvocation, ownerId: string): Promise<Snapshot> {
    let pending = snapshots.get(invocation);
    if (!pending) {
      // Capture before the resolver's first await. A reused object is not proof
      // that it still represents the same authenticated Run/call or owner.
      const original = structuredClone(invocationData(invocation));
      const commitGuard = invocation.kind === 'agent' ? invocation.withCommitGuard : undefined;
      const verify = () => {
        if (
          !isDeepStrictEqual(original, invocationData(invocation)) ||
          commitGuard !== (invocation.kind === 'agent' ? invocation.withCommitGuard : undefined)
        )
          throw denied();
      };
      pending = (async () => {
        const containers = options.containers();
        if (!containers) throw new AppStoreError('app_store_host_unavailable');
        const uses = structuredClone(await options.uses(invocation, ownerId));
        verify();
        if (
          uses.length > 128 ||
          new Set(uses.map((use) => use.installationId)).size !== uses.length
        )
          throw denied();
        const entries: Entry[] = [];
        for (const use of uses) {
          if (use.owner.kind !== 'local-owner' || use.owner.id !== ownerId) throw denied();
          for (const source of await containers.calendarSources(use)) {
            entries.push({ use, source });
            if (entries.length > 128) throw denied();
          }
          verify();
        }
        if (new Set(entries.map((entry) => entry.source.sourceId)).size !== entries.length)
          throw denied();
        return { ownerId, containers, entries, uses, verify };
      })();
      snapshots.set(invocation, pending);
    }
    const value = await pending;
    value.verify();
    if (value.ownerId !== ownerId || options.containers() !== value.containers) throw denied();
    return value;
  }
  async function sources(invocation: ApplicationInvocation, ownerId: string) {
    const value = await snapshot(invocation, ownerId);
    for (const use of value.uses) {
      const current = await value.containers.calendarSources(use);
      value.verify();
      const expected = value.entries
        .filter((entry) => entry.use.installationId === use.installationId)
        .map((entry) => entry.source);
      if (!isDeepStrictEqual(current, expected)) throw denied();
    }
    return structuredClone(value.entries.map((entry) => entry.source));
  }
  async function withSource<T>(
    invocation: ApplicationInvocation,
    ownerId: string,
    source: InstalledAgendaSource,
    task: (value: ExternalAppContainerData) => Promise<T>
  ): Promise<T> {
    const selected = structuredClone(source);
    const value = await snapshot(invocation, ownerId);
    const entry = value.entries.find((entry) => isDeepStrictEqual(entry.source, selected));
    if (!entry) throw denied();
    Object.freeze(selected.data.owner);
    Object.freeze(selected.data);
    Object.freeze(selected);
    const verify = () => {
      value.verify();
      if (options.containers() !== value.containers) throw denied();
    };
    const result = await options.withSourceAuthority(invocation, selected, () => {
      verify();
      return value.containers.withCalendarSource(
        entry.use,
        entry.source,
        {
          withResource: (_resource, action) =>
            options.withSourceAuthority(invocation, selected, async () => {
              verify();
              const result = await action();
              verify();
              return result;
            })
        },
        async (data) => {
          verify();
          const result = await task(data);
          verify();
          return result;
        }
      );
    });
    verify();
    return result;
  }
  const externalCalendars = createInstalledAgendaCalendars({
    sources,
    withSource: (invocation, ownerId, source, task) =>
      withSource(invocation, ownerId, source, (value) => task(value.data)),
    read: (invocation, source, range, externalId) =>
      withSource(invocation, source.data.owner.id, source, () =>
        options.read(invocation, source, range, externalId)
      ),
    ...(options.write
      ? {
          write: ((invocation, source, request, boundary) =>
            withSource(invocation, source.data.owner.id, source, () =>
              options.write!(invocation, source, request, boundary)
            )) satisfies NonNullable<InstalledAgendaCalendarsOptions['write']>
        }
      : {}),
    coordinate: options.coordinate
  });
  return {
    externalCalendars,
    async withInstalledSource<T>(
      invocation: ApplicationInvocation,
      ownerId: string,
      sourceId: string,
      task: () => Promise<T>
    ): Promise<T> {
      const source = (await sources(invocation, ownerId)).find(
        (source) => source.sourceId === sourceId
      );
      if (!source) throw denied();
      return withSource(invocation, ownerId, source, task);
    }
  };
}
