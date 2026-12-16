import { expect, it, vi } from 'vitest';
import type { AuthUser } from '../auth/AuthContext';
import { hostCapability, resolveHostProfile } from './hostCapabilities';

const carrier = vi.hoisted(() => ({ present: false }));
vi.mock('../api/mobileNativeTransport', () => ({
  hasMobileNativeCarrier: () => carrier.present
}));

const account = { kind: 'account' } as AuthUser;
const owner = { kind: 'local-owner' } as AuthUser;

it('resolves the carrier before the principal', () => {
  expect(resolveHostProfile({ nativeCarrier: false, localOwner: false })).toBe('web');
  expect(resolveHostProfile({ nativeCarrier: false, localOwner: true })).toBe('desktop');
  expect(resolveHostProfile({ nativeCarrier: true, localOwner: true })).toBe('mobile');
  expect(resolveHostProfile({ nativeCarrier: true, localOwner: false })).toBe('mobile');
});

it('answers from the resolved host', () => {
  carrier.present = false;
  expect(hostCapability('mobileRuntime')).toBe(false);
  expect(hostCapability('hostProcesses')).toBe(true);
  expect(hostCapability('deviceActions')).toBe(false);
  expect(hostCapability('localIdentity', account)).toBe(false);
  expect(hostCapability('localIdentity', owner)).toBe(true);

  carrier.present = true;
  expect(hostCapability('mobileRuntime')).toBe(true);
  expect(hostCapability('hostProcesses')).toBe(false);
  expect(hostCapability('deviceActions')).toBe(true);
  expect(hostCapability('localIdentity', null)).toBe(true);
});
