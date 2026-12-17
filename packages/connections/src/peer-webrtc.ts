import { isIPv4 } from 'node:net';
import { Duplex } from 'node:stream';
import type { RTCPeerConnection, RTCDataChannel } from 'werift';
import { PeerTrustError } from '@keeco/identity';
import {
  allowedIceAddress,
  allowedRelayAddress,
  publicPeerSdp,
  validatePeerSdp,
  type PeerIcePolicy
} from './peer-ice-policy.js';

const protocol = 'keeco.peer.tls.v1';
/** Ordered, reliable WebRTC bytes. TLS and the original peer grants remain above this adapter. */
function dataStream(pc: RTCPeerConnection, channel: RTCDataChannel): Duplex {
  let pending: (() => void) | undefined;
  const stream = new Duplex({
    highWaterMark: 32768,
    read() {},
    write(bytes: Buffer, _encoding, done) {
      try {
        if (channel.readyState !== 'open') throw new Error('peer_webrtc_closed');
        if (bytes.length > 262144) throw new Error('peer_webrtc_frame_too_large');
        for (let at = 0; at < bytes.length; at += 16384)
          channel.send(bytes.subarray(at, at + 16384));
        if (channel.bufferedAmount > 32768) pending = () => done();
        else done();
      } catch (error) {
        done(error as Error);
      }
    },
    destroy(error, done) {
      clearTimeout(timer);
      pending?.();
      pending = undefined;
      void pc.close().finally(() => done(error));
    }
  });
  const timer = setTimeout(() => stream.destroy(), 30000);
  timer.unref();
  channel.bufferedAmountLowThreshold = 16384;
  channel.bufferedAmountLow.subscribe(() => {
    const next = pending;
    pending = undefined;
    next?.();
  });
  channel.onMessage.subscribe((data) => {
    if (
      typeof data === 'string' ||
      data.length > 65536 ||
      stream.readableLength + data.length > 262144
    ) {
      stream.destroy(new Error('peer_webrtc_frame_invalid'));
      return;
    }
    stream.push(data);
  });
  channel.onclose = () => stream.destroy();
  channel.onerror = () => stream.destroy(new Error('peer_webrtc_failed'));
  stream.on('error', () => undefined);
  return stream;
}

export class PeerWebRtc {
  constructor(private readonly localAddress: () => string | null) {}

  private readonly peers = new Set<RTCPeerConnection>();
  private closed = false;
  private create(policy: PeerIcePolicy, PeerConnection: typeof RTCPeerConnection) {
    if (this.closed || this.peers.size >= 8)
      throw new PeerTrustError('peer_webrtc_unavailable', 503);
    // No implicit public STUN/TURN dependency or unapproved relay provider.
    const address = policy.address;
    if (!address || !isIPv4(address))
      throw new PeerTrustError('peer_webrtc_interface_unavailable', 503);
    // Disable automatic enumeration; werift's interface filter otherwise falls back
    // to all NICs when its normal enumeration excludes the approved address.
    const pc = new PeerConnection({
      iceServers: [],
      iceUseTcp: false,
      iceUseIpv6: false,
      iceUseIpv4: false,
      iceAdditionalHostAddresses: [address],
      iceInterfaceAddresses: { udp4: address },
      iceFilterCandidatePair: (pair) =>
        (allowedIceAddress(pair.remoteCandidate.host, policy) ||
          allowedRelayAddress(pair.remoteCandidate.host, policy)) &&
        pair.remoteCandidate.port >= 1024,
      iceFilterStunResponse: (_message, [host, port]) =>
        (allowedIceAddress(host, policy) || allowedRelayAddress(host, policy)) && port >= 1024
    });
    this.peers.add(pc);
    const cancel = () => {
      void pc.close();
    };
    policy.signal?.addEventListener('abort', cancel, { once: true });
    let checking = false;
    const monitor = policy.valid
      ? setInterval(() => {
          if (checking) return;
          checking = true;
          void policy.valid!()
            .then((valid) => {
              if (!valid) cancel();
            })
            .catch(cancel)
            .finally(() => {
              checking = false;
            });
        }, 1000)
      : undefined;
    monitor?.unref();
    const expiry = setTimeout(() => {
      void pc.close();
    }, 30000);
    expiry.unref();
    pc.connectionStateChange.subscribe((state) => {
      if (state === 'closed') {
        clearTimeout(expiry);
        clearInterval(monitor);
        policy.signal?.removeEventListener('abort', cancel);
        this.peers.delete(pc);
      }
    });
    return pc;
  }
  private configureIce(pc: RTCPeerConnection, policy: PeerIcePolicy) {
    // werift 0.25.2 supplies a public STUN default even for iceServers: [].
    // Its public ICE connection port must be cleared before every gathering.
    // This adapter never restarts ICE or reconfigures an established transport.
    if (!pc.iceTransports.length) throw new PeerTrustError('peer_webrtc_unavailable', 503);
    for (const transport of pc.iceTransports) {
      if (transport.gatheringState !== 'new')
        throw new PeerTrustError('peer_webrtc_unavailable', 503);
      delete transport.connection.stunServer;
      if (policy.stun) transport.connection.stunServer = [...policy.stun];
      transport.connection.options.stunGatherTimeout = 2;
      delete transport.connection.turnServer;
      // TURN is set only from the explicitly advertised server; credentials stay
      // in memory for this gathering and are never persisted.
      if (policy.turn) {
        transport.connection.turnServer = [...policy.turn.address];
        transport.connection.options.turnUsername = policy.turn.username;
        transport.connection.options.turnPassword = policy.turn.password;
      }
    }
  }
  async answer(
    sdp: string,
    accept: (stream: Duplex) => Promise<void>,
    options?: PeerIcePolicy
  ): Promise<string> {
    const { RTCPeerConnection } = await import('werift');
    const policy = this.policy(options);
    validatePeerSdp(sdp, policy);
    if (
      sdp.length > 24000 ||
      !sdp.includes('m=application') ||
      /m=(audio|video)/.test(sdp) ||
      (sdp.match(/^a=candidate:/gm)?.length ?? 0) > 16
    )
      throw new PeerTrustError('peer_webrtc_invalid', 400);
    const pc = this.create(policy, RTCPeerConnection);
    let accepted = false;
    pc.ondatachannel = ({ channel }) => {
      if (accepted) {
        void pc.close();
        return;
      }
      accepted = true;
      if (
        channel.label !== protocol ||
        channel.protocol !== protocol ||
        !channel.ordered ||
        channel.maxRetransmits !== null ||
        channel.maxPacketLifeTime !== null
      ) {
        void pc.close();
        return;
      }
      const attach = () => {
        // Buffer the initiating peer's TLS ClientHello while rechecking consent.
        const stream = dataStream(pc, channel);
        void (async () => {
          if (policy.valid && !(await policy.valid())) {
            stream.destroy();
            return;
          }
          await accept(stream);
        })().catch(() => pc.close());
      };
      if (channel.readyState === 'open') attach();
      else channel.onopen = attach;
    };
    try {
      if (policy.valid && !(await policy.valid()))
        throw new PeerTrustError('peer_webrtc_not_approved');
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const answer = await pc.createAnswer();
      this.configureIce(pc, policy);
      await pc.setLocalDescription(answer);
      const output = publicPeerSdp(pc.localDescription!.sdp, policy);
      if (!output.includes('a=candidate:'))
        throw new PeerTrustError('peer_webrtc_unavailable', 503);
      return output;
    } catch (error) {
      await pc.close();
      throw error;
    }
  }
  private policy(options?: PeerIcePolicy): PeerIcePolicy {
    const address = options?.address ?? this.localAddress();
    if (!address || !isIPv4(address))
      throw new PeerTrustError('peer_webrtc_interface_unavailable', 503);
    options?.signal?.throwIfAborted();
    return options ?? { address, publicOnly: false };
  }
  async connect(
    signal: (offer: string) => Promise<string>,
    options?: PeerIcePolicy
  ): Promise<Duplex> {
    const { RTCPeerConnection } = await import('werift');
    const policy = this.policy(options);
    const pc = this.create(policy, RTCPeerConnection);
    let openingTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const channel = pc.createDataChannel(protocol, { ordered: true, protocol });
      // Attach immediately so an early opening cannot lose the completion event.
      const opened = new Promise<Duplex>((resolve, reject) => {
        // A TURN allocation adds round trips before the channel can open.
        const timer = (openingTimer = setTimeout(
          () => {
            void pc.close();
            reject(new PeerTrustError('peer_webrtc_unavailable', 503));
          },
          policy.turn ? 10000 : 5000
        ));
        channel.onopen = () => {
          clearTimeout(timer);
          resolve(dataStream(pc, channel));
        };
        channel.onclose = () => {
          clearTimeout(timer);
          reject(new PeerTrustError('peer_webrtc_unavailable', 503));
        };
      });
      // Prevent a negotiation failure from leaving an unobserved timeout rejection.
      void opened.catch(() => undefined);
      const offer = await pc.createOffer();
      this.configureIce(pc, policy);
      await pc.setLocalDescription(offer);
      const offerSdp = publicPeerSdp(pc.localDescription!.sdp, policy);
      if (!offerSdp.includes('a=candidate:'))
        throw new PeerTrustError('peer_webrtc_unavailable', 503);
      const sdp = await signal(offerSdp);
      validatePeerSdp(sdp, policy);
      if (policy.valid && !(await policy.valid()))
        throw new PeerTrustError('peer_webrtc_not_approved');
      policy.signal?.throwIfAborted();
      if (
        sdp.length > 24000 ||
        !sdp.includes('m=application') ||
        /m=(audio|video)/.test(sdp) ||
        (sdp.match(/^a=candidate:/gm)?.length ?? 0) > 16
      )
        throw new PeerTrustError('peer_webrtc_invalid', 400);
      await pc.setRemoteDescription({ type: 'answer', sdp });
      const stream = await opened;
      const selected = pc.iceTransports[0]?.getSelectedCandidatePair();
      if (!selected) {
        stream.destroy();
        throw new PeerTrustError('peer_ice_path_invalid', 403);
      }
      // Without an explicitly configured TURN server a relayed pair is never
      // acceptable; with one, both relayed candidates must sit on that server.
      const relayed = [selected.local, selected.remote].filter((c) =>
        / typ relay(?: |$)/.test(c.candidate)
      );
      const candidateHost = (line: string) => line.trim().split(/\s+/)[4] ?? '';
      if (
        relayed.length &&
        (!policy.turn ||
          relayed.length < 2 ||
          relayed.some((c) => !allowedRelayAddress(candidateHost(c.candidate), policy)))
      ) {
        stream.destroy();
        throw new PeerTrustError('peer_ice_path_invalid', 403);
      }
      return stream;
    } catch (error) {
      clearTimeout(openingTimer);
      await pc.close();
      throw error;
    }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.peers].map((pc) => pc.close()));
    this.peers.clear();
  }
}
