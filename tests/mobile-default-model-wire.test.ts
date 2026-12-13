import { describe, expect, it } from 'vitest';
import { RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import { trustedRouteEntry } from '../apps/mobile/host/trusted-route-entry.js';
import { validateTrustedSettlement } from '../apps/mobile/src/trusted-abi.js';

const entryOf = (answer: unknown) =>
  trustedRouteEntry<null>(
    {
      method: 'GET',
      path: '/api/self/v1/models/default',
      operation: 'model.default.get',
      handler: async () => answer
    } satisfies HostRoute<null>,
    {
      payload: { safeParse: () => ({ success: true, data: {} }) },
      invalid: { ok: false, status: 400, code: 'invalid', message: 'invalid' },
      failure(error) {
        throw error;
      },
      context: async () => null
    }
  );

describe('a shared route answer on the native bridge', () => {
  it('crosses as its HTTP JSON projection', async () => {
    const i18n = { defaultLocale: 'zh-CN', translations: { 'en-US': { displayName: 'My model' } } };
    const changedAt = new Date('2026-01-02T03:04:05.000Z');
    const result = await entryOf({
      defaultModelId: 'local/model',
      effectiveModelId: null,
      modelOrigin: undefined,
      i18n,
      changedAt
    })(null);
    expect(result).toEqual({
      defaultModelId: 'local/model',
      effectiveModelId: null,
      i18n,
      changedAt: changedAt.toISOString()
    });
    expect(Object.hasOwn(result as object, 'modelOrigin')).toBe(false);
    expect(
      validateTrustedSettlement({ kind: 'completion', callId: 'test-default', ok: true, result }).ok
    ).toBe(true);
  });

  it('keeps the status of an answer that is not 200', async () => {
    expect(
      await entryOf(new RouteReply(201, { data: { id: 'p1', alias: undefined } }))(null)
    ).toEqual({
      ok: true,
      status: 201,
      body: { data: { id: 'p1' } }
    });
  });
});
