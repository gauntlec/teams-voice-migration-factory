// A software security key for tests: a real P-256 key pair and hand-built WebAuthn answers (packed in CBOR as a real key does), so
// the server's WebAuthn library checks them exactly as it would a hardware key's. Attestation "none", like the server asks for.
import { generateKeyPairSync, hash, randomBytes, sign, type KeyObject } from 'node:crypto';

type Cbor = number | string | Buffer | Map<number | string, Cbor>;

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

/** Just enough CBOR for an attestation object and a COSE key. */
export function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') {
    const b = Buffer.from(v, 'utf8');
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const parts: Buffer[] = [head(5, v.size)];
  for (const [k, val] of v) parts.push(cbor(k), cbor(val));
  return Buffer.concat(parts);
}

const b64url = (b: Buffer) => b.toString('base64url');
/** SHA-256 of WebAuthn data (the site's id and the page's answer), as the WebAuthn standard says. Nothing secret is hashed here. */
const sha256 = (b: Buffer | string) => hash('sha256', b, 'buffer');

function counterBytes(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

export interface SoftKeyOptions {
  /** Start the signature counter here (0 = a passkey that does not count). */
  counter?: number;
  /** Count up on every use (a hardware key does). */
  counts?: boolean;
}

export class SoftKey {
  readonly credentialId = randomBytes(16);
  private readonly privateKey: KeyObject;
  private readonly publicJwk: { x: string; y: string };
  counter: number;
  private readonly counts: boolean;

  constructor(opts: SoftKeyOptions = {}) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    this.publicJwk = { x: jwk.x, y: jwk.y };
    this.counter = opts.counter ?? 0;
    this.counts = opts.counts ?? true;
  }

  get id(): string {
    return b64url(this.credentialId);
  }

  private coseKey(): Buffer {
    return cbor(
      new Map<number, Cbor>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, Buffer.from(this.publicJwk.x, 'base64url')],
        [-3, Buffer.from(this.publicJwk.y, 'base64url')],
      ]),
    );
  }

  /** The browser's answer to `navigator.credentials.create` for these options, as if made on a page at `origin`. */
  register(options: { challenge: string; rp: { id?: string } }, origin: string, over: { rpId?: string } = {}) {
    const rpId = over.rpId ?? options.rp.id!;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }));
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credentialId.length, 0);
    const authData = Buffer.concat([
      sha256(rpId),
      Buffer.from([0x41]), // user present + attested credential data
      counterBytes(this.counter),
      Buffer.alloc(16), // aaguid
      idLen,
      this.credentialId,
      this.coseKey(),
    ]);
    const attestationObject = cbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key' as const,
      response: { clientDataJSON: b64url(clientDataJSON), attestationObject: b64url(attestationObject), transports: ['usb'] },
      clientExtensionResults: {},
    };
  }

  /** The browser's answer to `navigator.credentials.get`. `over` makes a bad one: another site, page address or counter. */
  answer(options: { challenge: string; rpId?: string }, origin: string, over: { rpId?: string; counter?: number; challenge?: string } = {}) {
    if (over.counter === undefined && this.counts) this.counter += 1;
    const counter = over.counter ?? this.counter;
    const rpId = over.rpId ?? options.rpId!;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: over.challenge ?? options.challenge, origin, crossOrigin: false }));
    const authData = Buffer.concat([sha256(rpId), Buffer.from([0x01]), counterBytes(counter)]);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key' as const,
      response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature) },
      clientExtensionResults: {},
    };
  }
}
