import { z } from 'zod';
import { decodeBase64Text } from './base64.js';
import { decodeUtf8Bytes } from './utf8.js';
import { PeerAnyInvitationSchema } from './peer-connections.js';
import {
  readPeerConnectionReference,
  peerConnectionReference
} from './peer-connection-reference.js';

export const CONNECTION_CODE_LIMIT = 16000;
export type ConnectionCode =
  | { kind: 'account'; code: string; origin: string }
  | {
      kind: 'device';
      code: string;
      deviceId?: string;
      label?: string;
      expiresAt?: string;
      remote?: boolean;
      relayService?: { baseUrl: string; instanceId?: string };
      serviceOrigin?: string;
    }
  | { kind: 'service'; origin: string }
  | { kind: 'enterprise'; code: string; origin: string };

function serviceOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('连接地址必须是 HTTPS 服务域名。');
  return url.origin;
}

const accountCode = z.strictObject({
  version: z.literal(1),
  origin: z.string().max(2048),
  code: z.string().min(1).max(512)
});
const enterpriseCode = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9-]+$/);
const decode = (value: string): unknown => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('连接码格式无效。');
  return JSON.parse(decodeUtf8Bytes(decodeBase64Text(value)));
};

function deviceInvitation(code: string) {
  const invitation = PeerAnyInvitationSchema.parse(decode(code));
  return {
    kind: 'device' as const,
    code,
    deviceId: invitation.deviceId,
    label: invitation.label,
    expiresAt: invitation.expiresAt,
    ...(invitation.version === 2
      ? {
          remote: true,
          relayService: {
            baseUrl: serviceOrigin(invitation.relay.baseUrl),
            instanceId: invitation.relay.instanceId
          }
        }
      : {})
  };
}

/** Classification only. The existing trusted owners verify and consume every code. */
export function readConnectionCode(input: string): ConnectionCode {
  const value = input.trim();
  if (!value || value.length > CONNECTION_CODE_LIMIT) throw new Error('连接码为空或过长。');
  const reference = readPeerConnectionReference(value);
  if (reference)
    return {
      kind: 'device',
      code: value,
      ...(reference.relay ? { remote: true, relayService: { baseUrl: reference.endpoint } } : {}),
      ...(reference.serviceOrigin ? { serviceOrigin: reference.serviceOrigin } : {})
    };
  if (value.startsWith('keeco-service:')) {
    return { kind: 'service', origin: serviceOrigin(value.slice('keeco-service:'.length)) };
  }
  if (value.startsWith('keeco-card:')) {
    const card = z
      .strictObject({
        version: z.literal(1),
        device: z.string().max(14000),
        serviceOrigin: z.string().max(2048).optional()
      })
      .parse(JSON.parse(value.slice('keeco-card:'.length)));
    // No recursive cards or embedded account bearer credentials.
    return {
      ...deviceInvitation(card.device),
      ...(card.serviceOrigin ? { serviceOrigin: serviceOrigin(card.serviceOrigin) } : {})
    };
  }
  if (value.startsWith('keeco-connect:')) {
    if (value.length > 4096) throw new Error('连接码过长。');
    if (value.startsWith('keeco-connect:https://')) {
      const url = new URL(value.slice('keeco-connect:'.length));
      if (
        url.username ||
        url.password ||
        url.search ||
        url.pathname !== '/' ||
        !/^[A-Za-z0-9_-]{1,512}$/.test(url.hash.slice(1))
      )
        throw new Error('连接码格式无效。');
      return { kind: 'account', code: value, origin: serviceOrigin(url.origin) };
    }
    const parsed = accountCode.parse(decode(value.slice('keeco-connect:'.length)));
    return { kind: 'account', code: value, origin: serviceOrigin(parsed.origin) };
  }
  if (value.startsWith('https://')) {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.pathname !== '/device/authorize')
      throw new Error('这不是 KeeCo 连接二维码。');
    const params = new URLSearchParams(url.hash.slice(1));
    if (
      [...params.keys()].some((key) => key !== 'enterprise') ||
      params.getAll('enterprise').length !== 1
    )
      throw new Error('企业邀请码格式无效。');
    return {
      kind: 'enterprise',
      origin: serviceOrigin(url.origin),
      code: enterpriseCode.parse(params.get('enterprise'))
    };
  }
  const code = value.startsWith('keeco-peer:') ? value.slice('keeco-peer:'.length) : value;
  try {
    return deviceInvitation(code);
  } catch {
    throw new Error('这不是有效的 KeeCo 企业或设备连接码。');
  }
}

/** UI encoding only: entity identifiers and invitation secrets come from the trusted owner. */
export function deviceConnectionCard(code: string, origin?: string): string {
  const reference = readPeerConnectionReference(code);
  if (reference)
    return peerConnectionReference({
      ...reference,
      ...(origin ? { serviceOrigin: serviceOrigin(origin) } : {})
    });
  PeerAnyInvitationSchema.parse(decode(code));
  const card = {
    version: 1,
    device: code,
    ...(origin ? { serviceOrigin: serviceOrigin(origin) } : {})
  };
  // The existing invitation is already base64url; avoid encoding it a second time.
  const encoded = `keeco-card:${JSON.stringify(card)}`;
  if (encoded.length > CONNECTION_CODE_LIMIT) throw new Error('连接码过长。');
  return encoded;
}

export function serviceConnectionCard(origin: string): string {
  return `keeco-service:${serviceOrigin(origin)}`;
}

export function accountConnectionCard(origin: string, code: string): string {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(code)) throw new Error('连接码格式无效。');
  return `keeco-connect:${serviceOrigin(origin)}#${code}`;
}

export function enterpriseInvitationUrl(origin: string, code: string): string {
  return `${serviceOrigin(origin)}/device/authorize#${new URLSearchParams({ enterprise: enterpriseCode.parse(code) })}`;
}

export const desktopConnectionProtocol = 'keeco-device';

/** The OS launch carries a service address only. The app and the Web session authorize separately. */
export function desktopConnectionLink(origin: string): string {
  return `${desktopConnectionProtocol}://connect?${new URLSearchParams({ origin: serviceOrigin(origin) })}`;
}

export function readDesktopConnectionLink(input: string): string | undefined {
  if (!input.startsWith(`${desktopConnectionProtocol}://`) || input.length > 4096) return;
  try {
    const url = new URL(input);
    const origins = url.searchParams.getAll('origin');
    if (
      url.host !== 'connect' ||
      url.username ||
      url.password ||
      url.pathname ||
      url.hash ||
      origins.length !== 1 ||
      [...url.searchParams.keys()].some((key) => key !== 'origin')
    )
      return;
    return serviceOrigin(origins[0]!);
  } catch {
    return;
  }
}
