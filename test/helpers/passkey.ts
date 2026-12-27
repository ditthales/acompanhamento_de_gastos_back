import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** CBOR só do que o WebAuthn usa: inteiros, textos, bytes e mapas (RFC 8949). */
function cbor(value: number | string | Buffer | Map<number | string, unknown>): Buffer {
  const head = (major: number, n: number) =>
    n < 24
      ? Buffer.from([(major << 5) | n])
      : n < 256
        ? Buffer.from([(major << 5) | 24, n])
        : Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string')
    return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([
    head(5, value.size),
    ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v as Parameters<typeof cbor>[0])]),
  ]);
}

const b64 = (data: Buffer | string) => Buffer.from(data).toString('base64url');
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

/** O que cada teste estraga de propósito. */
interface Overrides {
  origin?: string;
  rpId?: string;
  /** `false`: o aparelho não conferiu o rosto nem a digital. */
  verified?: boolean;
  counter?: number;
  userHandle?: string;
  type?: string;
  /** Atestado com certificado do fabricante. */
  certificate?: boolean;
}

/** Um aparelho de mentira, que assina de verdade (ES256), como um telefone. Guarda uma chave. */
export class FakeAuthenticator {
  readonly id = randomBytes(16);
  private readonly keys: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync(
    'ec',
    { namedCurve: 'P-256' },
  );
  private userHandle = '';

  create(options: { challenge: string; user: { id: string } }, o: Overrides = {}) {
    this.userHandle = options.user.id;
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const publicKey = cbor(
      new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
    const credential = Buffer.concat([
      Buffer.alloc(16), // o modelo do aparelho, que fica anônimo
      Buffer.from([0, this.id.length]),
      this.id,
      publicKey,
    ]);
    const statement = o.certificate
      ? new Map<string, unknown>([
          ['alg', -7],
          ['sig', randomBytes(70)],
          ['x5c', new Map()],
        ])
      : new Map();
    const attestation = new Map<string, unknown>([
      ['fmt', o.certificate ? 'packed' : 'none'],
      ['attStmt', statement],
      ['authData', Buffer.concat([this.authData(o, 0x40), credential])],
    ]);
    return {
      ...this.base(),
      response: {
        clientDataJSON: this.clientData('webauthn.create', options.challenge, o),
        attestationObject: b64(cbor(attestation)),
        transports: ['internal', 'hybrid'],
      },
    };
  }

  get(options: { challenge: string }, o: Overrides = {}) {
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, o);
    const authData = this.authData(o);
    const signed = Buffer.concat([authData, sha256(Buffer.from(clientDataJSON, 'base64url'))]);
    return {
      ...this.base(),
      response: {
        clientDataJSON,
        authenticatorData: b64(authData),
        signature: b64(sign('sha256', signed, this.keys.privateKey)),
        userHandle: o.userHandle ?? this.userHandle,
      },
    };
  }

  private base() {
    const id = b64(this.id);
    return {
      id,
      rawId: id,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    };
  }

  private clientData(type: string, challenge: string, o: Overrides) {
    const origin = o.origin ?? 'http://localhost:5173';
    return b64(JSON.stringify({ type: o.type ?? type, challenge, origin, crossOrigin: false }));
  }

  private authData({ rpId = 'localhost', verified = true, counter = 0 }: Overrides, flags = 0) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    // Presente (0x01) e conferido (0x04).
    return Buffer.concat([
      sha256(rpId),
      Buffer.from([flags | 0x01 | (verified ? 0x04 : 0)]),
      count,
    ]);
  }
}
