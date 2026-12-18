import { describe, expect, it } from 'vitest';
import {
  accountConnectionCard,
  deviceConnectionCard,
  gatewayKeyTransferCode,
  nodePairingQrValue,
  type NodePairingQrPayload,
  pairingCodeFromCarrier,
  peerConnectionReference,
  readConnectionCode,
  readGatewayKeyTransferCode,
  readNodePairingQr,
  readPeerConnectionReference
} from '@keeco/contracts';
import { parseDeviceAuthorization } from '../packages/execution-plane/src/device-authorization.js';

const reference = {
  endpoint: 'https://192.168.1.2:9000',
  fingerprint: 'ab'.repeat(32),
  secret: 'a'.repeat(43)
};
describe('compact connection QR contracts', () => {
  it('accepts only a gateway ticket for a canonical HTTPS origin', () => {
    const transfer = {
      version: 1 as const,
      name: '手机',
      origin: 'https://gateway.example:8443',
      ticket: 'a'.repeat(43),
      expiresAt: '2026-12-18T03:00:00.000Z'
    };
    const code = gatewayKeyTransferCode(transfer);
    expect(readGatewayKeyTransferCode(code)).toEqual(transfer);
    for (const extra of [
      { apiKey: 'keeco-sk-' + 'a'.repeat(48) },
      { version: 2 },
      { origin: 'http://gateway.example' },
      { origin: 'https://127.0.0.1' },
      { origin: 'https://gateway.example@another.example' },
      { origin: 'https://gateway.example/other' }
    ]) {
      expect(() =>
        readGatewayKeyTransferCode('keeco-api-key:' + JSON.stringify({ ...transfer, ...extra }))
      ).toThrow();
    }
  });

  it('preserves the full pin and credential without encoding certificate or display metadata', () => {
    const code = peerConnectionReference(reference);
    expect(code.length).toBeLessThan(140);
    expect(readPeerConnectionReference(code)).toEqual(reference);
    expect(readConnectionCode(code)).toEqual({ kind: 'device', code });
    expect(
      readPeerConnectionReference(deviceConnectionCard(code, 'https://service.example'))
    ).toEqual({
      ...reference,
      serviceOrigin: 'https://service.example'
    });
  });
  it('losslessly carries existing relay UUID v7 identifiers and ticket', () => {
    const remote = {
      ...reference,
      endpoint: 'https://service.example',
      relay: {
        invitationId: '019a1234-0000-7000-8000-000000000101',
        deviceId: '019a1234-0000-7000-8000-000000000102',
        ticket: 'b'.repeat(43)
      }
    };
    const code = peerConnectionReference(remote);
    expect(code.length).toBeLessThan(240);
    expect(readPeerConnectionReference(code)).toEqual(remote);
    expect(readConnectionCode(code)).toMatchObject({ kind: 'device', remote: true });
  });
  it('rejects malformed pins, ambiguous fields, unsafe endpoints and malformed relay identity', () => {
    const code = peerConnectionReference(reference);
    for (const bad of [
      code.replace('https:', 'http:'),
      code.replace('192.168.1.2', 'external.example'),
      code.replace('#', '?redirect=https://evil.example#'),
      code.replace('#', '?service=https://a.example&service=https://b.example#'),
      code.replace('#', '/path#'),
      code + '.extra',
      code.replace('#', '#A'),
      code.replace('https://', 'https://user:password@'),
      code.slice(0, -1),
      code + '.' + 'A'.repeat(22) + '.' + 'A'.repeat(22) + '.' + 'a'.repeat(43)
    ])
      expect(() => readPeerConnectionReference(bad)).toThrow();
  });
  it('uses the same compact account code in the browser classifier and trusted consumer', () => {
    const token = 'pair_' + 'a'.repeat(43);
    const code = accountConnectionCard('https://service.example', token);
    expect(code.length).toBeLessThan(100);
    expect(readConnectionCode(code)).toEqual({
      kind: 'account',
      origin: 'https://service.example',
      code
    });
    expect(parseDeviceAuthorization(code)).toEqual({
      version: 1,
      origin: 'https://service.example',
      code: token
    });
    const legacy = `keeco-connect:${Buffer.from(JSON.stringify({ version: 1, origin: 'https://service.example', code: token })).toString('base64url')}`;
    expect(parseDeviceAuthorization(legacy)).toEqual(parseDeviceAuthorization(code));
    expect(readConnectionCode(legacy).kind).toBe('account');
    for (const bad of [
      code.replace('#', '?redirect=1#'),
      code.replace('#', '/extra#'),
      code.replace('#', '#a.b'),
      code.replace('https://', 'https://user@')
    ]) {
      expect(() => readConnectionCode(bad)).toThrow();
      expect(() => parseDeviceAuthorization(bad)).toThrow();
    }
  });
});

describe('node pairing QR payload', () => {
  const payload: NodePairingQrPayload = {
    version: 1,
    code: 'ABCD2345EFGH',
    expiresMs: 1_800_000_000_000,
    kinds: ['browser'],
    providers: ['playwright'],
    deviceId: '0192f6a1-0000-7000-8000-4d5e6f7a8305'
  };

  it('keeps the code, capability, driver, expiry and device in the scanned value', () => {
    const value = nodePairingQrValue(payload);
    expect(readNodePairingQr(value)).toEqual(payload);
    expect(pairingCodeFromCarrier(value, payload.expiresMs - 1)).toBe(payload.code);
    expect(pairingCodeFromCarrier(payload.code)).toBe(payload.code);
  });

  it('refuses an expired or incomplete payload before the code can be consumed', () => {
    const value = nodePairingQrValue(payload);
    expect(() => pairingCodeFromCarrier(value, payload.expiresMs)).toThrow('配对码已过期');
    expect(() => pairingCodeFromCarrier(value.replace('"browser"', '"files"'))).toThrow(
      '配对码格式无效'
    );
    expect(() => readNodePairingQr('keeco-node-pair:')).toThrow();
  });
});
