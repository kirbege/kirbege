/**
 * A software passkey for tests: makes the same registration and sign-in responses a browser and a device would
 * (P-256, attestation "none", user present and verified), so the hub's real WebAuthn checks run end to end.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const b64url = (b: Uint8Array | Buffer) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();

export class SoftPasskey {
  readonly id = randomBytes(16);
  private readonly key: KeyObject;
  private readonly pub: { x: Buffer; y: Buffer };
  counter = 0;
  constructor(readonly rpId: string, readonly origin: string) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.pub = { x: Buffer.from(jwk.x!, 'base64url'), y: Buffer.from(jwk.y!, 'base64url') };
  }

  private authData(flags: number, attested: boolean): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const parts = [sha256(this.rpId), Buffer.from([flags]), count];
    if (attested) {
      const cose = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, this.pub.x], [-3, this.pub.y]]);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.id.length);
      parts.push(Buffer.alloc(16), len, this.id, Buffer.from(isoCBOR.encode(cose)));
    }
    return Buffer.concat(parts);
  }

  /** The browser's answer to navigator.credentials.create(options), as JSON for the hub. */
  register(options: { challenge: string }, overrides: { origin?: string; uv?: boolean } = {}): string {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: overrides.origin ?? this.origin, crossOrigin: false }));
    const flags = 0x01 | (overrides.uv === false ? 0 : 0x04) | 0x40; // user present, verified, attested credential data
    const attestationObject = isoCBOR.encode(new Map<string, string | Map<string, never> | Uint8Array>([['fmt', 'none'], ['attStmt', new Map<string, never>()], ['authData', this.authData(flags, true)]]));
    return JSON.stringify({ id: b64url(this.id), rawId: b64url(this.id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64url(clientDataJSON), attestationObject: b64url(attestationObject), transports: ['internal'] } });
  }

  /** The browser's answer to navigator.credentials.get(options). */
  assert(options: { challenge: string }, overrides: { origin?: string; counter?: number } = {}): string {
    this.counter = overrides.counter ?? this.counter + 1;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: overrides.origin ?? this.origin, crossOrigin: false }));
    const authData = this.authData(0x01 | 0x04, false);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), { key: this.key, dsaEncoding: 'der' });
    return JSON.stringify({ id: b64url(this.id), rawId: b64url(this.id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature) } });
  }
}
