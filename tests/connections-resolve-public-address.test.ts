import { expect, it } from 'vitest';
import { resolvePublicAddress } from '../packages/connections/src/http-request.js';

it('rejects 6to4, Teredo, benchmarking, and ORCHID IPv6 addresses inside 2000::/3', async () => {
  const nonPublicV6 = [
    '2002:7f00:1::1',
    '2002:a9fe:a9fe::1',
    '2001::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1'
  ];

  for (const address of nonPublicV6) {
    await expect(
      resolvePublicAddress('api.example.com', async () => [{ address }]),
      address
    ).rejects.toMatchObject({ code: 'http_request_blocked_host' });
  }
});

it('rejects Azure WireServer IMDS, 6to4 relay anycast, and RFC 9637 documentation addresses', async () => {
  for (const address of ['168.63.129.16', '192.88.99.1', '3fff::1']) {
    await expect(
      resolvePublicAddress('api.example.com', async () => [{ address }]),
      address
    ).rejects.toMatchObject({ code: 'http_request_blocked_host' });
  }
});

it('allows genuine public IPv6 and IPv4 addresses', async () => {
  for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888', '93.184.216.34']) {
    expect(await resolvePublicAddress('api.example.com', async () => [{ address }])).toBe(address);
  }
});
