import { createHash, createHmac, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// RFC 8410 OneAsymmetricKey prefix for a 32-byte Ed25519 seed.
const ed25519Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');

async function signingIdentity(identityKeyFile: string | undefined, vaultSeed: string) {
  const privateKey = identityKeyFile
    ? createPrivateKey(await readFile(identityKeyFile))
    : createPrivateKey({
        format: 'der',
        type: 'pkcs8',
        key: Buffer.concat([
          ed25519Prefix,
          createHmac('sha256', vaultSeed).update('keeco.local-identity.v1').digest()
        ])
      });
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 identity key required');
  const identityKey = createPublicKey(privateKey).export({ format: 'jwk' }).x!;
  return { privateKey, identityKey };
}

export async function identityProof(
  identityKeyFile: string | undefined,
  vaultSeed: string,
  origin: string,
  exchange: {
    grantType: string;
    token: string;
    nonce: string;
    keecoUserId: string;
    expectedUserId?: string;
  }
) {
  const { privateKey, identityKey } = await signingIdentity(identityKeyFile, vaultSeed);
  const signedAt = String(Math.floor(Date.now() / 1000));
  const message = [
    'keeco.identity.v1',
    origin,
    exchange.grantType,
    createHash('sha256').update(exchange.token).digest('hex'),
    exchange.nonce,
    exchange.keecoUserId,
    exchange.expectedUserId ?? '',
    signedAt
  ].join('\n');
  return {
    identityKey,
    signedAt,
    signature: sign(null, Buffer.from(message), privateKey).toString('base64url')
  };
}
