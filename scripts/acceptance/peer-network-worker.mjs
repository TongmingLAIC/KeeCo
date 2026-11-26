import { createInterface } from 'node:readline';
import { PeerWebRtc } from '../../packages/connections/dist/peer-webrtc.js';
import { resolvePeerStun } from '../../packages/connections/dist/peer-ice-policy.js';
import {
  generatePeerCertificate,
  openPeerTlsListener
} from '../../packages/connections/dist/peer-tls.js';
import { newEntityId } from '@keeco/ids';

const [address, stunServer] = process.argv.slice(2);
const keys = await generatePeerCertificate(newEntityId());
const rtc = new PeerWebRtc(() => address);
const policy = { address, publicOnly: true, stun: await resolvePeerStun(stunServer) };
let expected;
const listener = await openPeerTlsListener({
  device: { ...keys, accountId: newEntityId(), label: 'Isolated network acceptance' },
  privateKey: keys.privateKey,
  address: '127.0.0.1',
  port: 0,
  handle: async (path, body, peer) => {
    if (path !== '/v1/hello' || peer.fingerprint !== expected) throw Error('unexpected_peer');
    return { challenge: body.challenge, transport: 'TLSv1.3', checked: true };
  }
});
const lines = createInterface({ input: process.stdin });
console.log(JSON.stringify({ certificate: keys.certificate }));
try {
  for await (const line of lines) {
    const request = JSON.parse(line);
    expected = request.fingerprint;
    const sdp = await rtc.answer(request.sdp, async (stream) => listener.accept(stream), policy);
    console.log(JSON.stringify({ sdp }));
  }
} finally {
  await rtc.close();
  await listener.close();
}
