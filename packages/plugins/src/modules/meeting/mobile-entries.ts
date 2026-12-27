import type {
  MobileSessionContext,
  MobileEntry as TrustedEntryHandler
} from '../../composition/slots/mobile.host.js';
import { meetingProjection, interruptLocalMeetings } from './portable.js';
import { mobileMeetingPayloads } from '@keeco/contracts/mobile-native-bridge';
import { meetingRoutes, type MeetingRouteContext } from '@keeco/contracts/meeting-routes';
import {
  createMeetingService,
  createMeetingStore,
  type MeetingActor,
  type MeetingService
} from './portable.js';
import { createMeetingTaskPort } from './portable.js';
import { trustedRouteEntry } from '@keeco/plugin-platform/composition/portable';
import { applyMeetingSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';

export async function registerTrustedMeetings(context: MobileSessionContext) {
  let result!: Awaited<ReturnType<typeof openMeetingEntries>>;
  await context.composition.mount({
    name: '@keeco/plugins/meeting',
    projection: meetingProjection,
    plugin: {
      name: 'keeco-mobile-meeting',
      provide: ['meeting'],
      async apply(ctx) {
        const owner = await openMeetingEntries(context);
        ctx.effect(() => () => owner.service.dispose());
        ctx.provide('meeting', owner.service);
        result = owner;
      }
    }
  });
  return result;
}

async function openMeetingEntries(context: MobileSessionContext) {
  const { driver, resolve } = context;
  const actor = async (): Promise<MeetingActor> => {
    const account = await resolve();
    if (!account?.scope) throw Object.assign(new Error('请重新打开 KeeCo。'), { statusCode: 401 });
    return {
      ownerId: account.ownerId,
      tenantId: account.scope.tenantId,
      userId: account.scope.userId
    };
  };
  const service = deferredMeetingService(async () => {
    await applyMeetingSchema(driver);
    await interruptLocalMeetings(sqliteEngine(driver));
    return createMeetingService({
      store: createMeetingStore(sqliteEngine(driver)),
      sessions: context.sessions,
      sessionProjects: (actor, ids) => context.projects.sessionProjects(actor, ids),
      validateActor: async (expected) => {
        const current = await actor();
        if (
          current.ownerId !== expected.ownerId ||
          current.tenantId !== expected.tenantId ||
          current.userId !== expected.userId
        )
          throw Object.assign(new Error('无权访问该会议。'), { statusCode: 403 });
      },
      verifyAudio: async (actor, id) => {
        if (context.metadata) return context.metadata(actor, id);
        throw Object.assign(new Error('录音附件存储暂不可用，请保留本机录音后重试。'), {
          statusCode: 503
        });
      },
      tasks: createMeetingTaskPort({
        service: () => context.service,
        admission: context.admission,
        runs: () => context.runs,
        workspaceId: 'personal',
        ledger: context.ledger,
        ceiling: async (expected) => {
          const current = await actor();
          if (current.ownerId !== expected.ownerId)
            throw Object.assign(new Error('无权访问该会议。'), { statusCode: 403 });
          return { tenantId: current.tenantId, workspaceId: 'personal' };
        }
      })
    });
  });
  const entries = new Map<string, TrustedEntryHandler>();
  for (const route of meetingRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<MeetingRouteContext>(route, {
        payload: mobileMeetingPayloads[route.operation],
        request: ({ command, history, ...query }) => ({
          query: { ...query, ...(history ? { history: '1' } : {}) },
          body: command
        }),
        invalid: {
          ok: false,
          status: 400,
          code: 'INVALID_REQUEST',
          message: '请求内容无效，请检查后重试。'
        },
        failure(error) {
          if (
            !(error instanceof Error) ||
            !('statusCode' in error) ||
            typeof error.statusCode !== 'number'
          )
            throw error;
          return {
            ok: false,
            status: error.statusCode,
            code: error.statusCode === 503 ? 'SERVICE_UNAVAILABLE' : 'INVALID_REQUEST',
            message: error.message
          };
        },
        async context() {
          const current = await actor();
          return {
            catalog: (query) => service.catalog(current, query),
            get: (sessionId, history) => service.get(current, sessionId, history),
            command: (sessionId, command) => service.command(current, sessionId, command)
          };
        }
      })
    );
  return { service, entries };
}

// Both trusted routes and authorized model tools use this single Cordis owner.
function deferredMeetingService(open: () => Promise<MeetingService>): MeetingService {
  let pending: Promise<MeetingService> | undefined;
  let closed = false;
  const get = async () => {
    if (closed) throw new Error('meeting_host_unavailable');
    const service = await (pending ??= open().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
    if (closed) throw new Error('meeting_host_unavailable');
    return service;
  };
  return {
    get available() {
      return !closed;
    },
    async dispose() {
      closed = true;
      const service = await pending?.catch(() => undefined);
      await service?.dispose();
    },
    get: async (...args) => (await get()).get(...args),
    recoverResearch: async () => (await get()).recoverResearch(),
    catalog: async (...args) => (await get()).catalog(...args),
    overview: async (...args) => (await get()).overview(...args),
    command: async (...args) => (await get()).command(...args),
    evidence: async (...args) => (await get()).evidence(...args),
    next: async (...args) => (await get()).next(...args),
    update: async (...args) => (await get()).update(...args),
    notices: async (...args) => (await get()).notices(...args),
    context: async (...args) => (await get()).context(...args),
    validateContext: async (...args) => (await get()).validateContext(...args),
    withAction: async (actor, subjectId, selection, consume) =>
      (await get()).withAction(actor, subjectId, selection, consume)
  };
}
