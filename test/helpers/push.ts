import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asOwner } from './db.js';

/** Par VAPID só dos testes. */
export const TEST_VAPID = (() => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    VAPID_PUBLIC_KEY: ecdh.getPublicKey('base64url'),
    // A chave pode começar com zeros, que o Node corta.
    VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()])
      .subarray(-32)
      .toString('base64url'),
    VAPID_SUBJECT: 'https://app.exemplo.com',
  };
})();

export interface TestDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Um aparelho, como `PushSubscription.toJSON()` o descreve. */
export function makeDevice(
  endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString('hex')}`,
): TestDevice {
  const ecdh = createECDH('prime256v1');
  return {
    endpoint,
    keys: { p256dh: ecdh.generateKeys('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

/** O que chegou ao serviço de envio, já decifrado com as chaves do aparelho. */
export interface Delivery {
  path: string;
  headers: IncomingHttpHeaders;
  message: unknown;
}

/** Decifra `aes128gcm` (RFC 8188 e 8291), como o navegador faria. Escrito à parte do código de envio. */
function decrypt(body: Buffer, device: ECDH, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const keyLength = body[20]!;
  const sender = body.subarray(21, 21 + keyLength);
  const sealed = body.subarray(21 + keyLength);
  const hkdf = (secret: Buffer, salt: Buffer, info: Buffer, size: number) =>
    Buffer.from(hkdfSync('sha256', secret, salt, info, size));
  const secret = hkdf(
    device.computeSecret(sender),
    auth,
    Buffer.concat([Buffer.from('WebPush: info\0'), device.getPublicKey(), sender]),
    32,
  );
  const key = hkdf(secret, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(secret, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  return plain.subarray(0, plain.lastIndexOf(2));
}

/**
 * Um serviço de envio de mentira, em `https://localhost`. `respond` diz o que responder a cada caminho;
 * sem resposta, `201`. Como a Apple, recusa o `Topic` que não decodifica como base64url (BE-199).
 */
export class FakePushService {
  readonly deliveries: Delivery[] = [];
  /** O que vem no corpo de toda resposta. */
  answer = 'corpo que ninguém lê';
  /** Caminho → código, código com cabeçalhos ou `'mudo'`, que nunca responde. */
  readonly respond = new Map<string, number | [number, OutgoingHttpHeaders] | 'mudo'>();
  private readonly devices = new Map<string, { ecdh: ECDH; auth: Buffer }>();
  private readonly dir = mkdtempSync(path.join(tmpdir(), 'push-'));
  private server!: Server;
  ca!: string;

  async start(): Promise<this> {
    const [key, cert] = [path.join(this.dir, 'key.pem'), path.join(this.dir, 'cert.pem')];
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
        ...['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
        ...['-keyout', key, '-out', cert],
      ],
      { stdio: 'ignore' },
    );
    this.ca = readFileSync(cert, 'utf8');
    this.server = createServer({ key: readFileSync(key), cert: this.ca }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const { ecdh, auth } = this.devices.get(req.url!)!;
        this.deliveries.push({
          path: req.url!,
          headers: req.headers,
          message: JSON.parse(decrypt(Buffer.concat(chunks), ecdh, auth).toString()),
        });
        const topic = req.headers.topic;
        if (typeof topic === 'string' && topic.length % 4 === 1) {
          res.writeHead(400).end('{"reason":"BadWebPushTopic"}');
          return;
        }
        const answer = this.respond.get(req.url!) ?? 201;
        if (answer === 'mudo') return;
        const [status, headers] = Array.isArray(answer) ? answer : [answer, {}];
        res.writeHead(status, headers).end(this.answer);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return this;
  }

  /** Grava um aparelho ligado a este serviço, direto no banco: a API recusaria `localhost`. */
  /** O mesmo caminho com outra pessoa é o mesmo aparelho, com duas contas (BE-213). */
  async addDevice(user: { id: string }, pathname: string): Promise<string> {
    const known = this.devices.get(pathname);
    const ecdh = known?.ecdh ?? createECDH('prime256v1');
    const auth = known?.auth ?? randomBytes(16);
    if (!known) ecdh.generateKeys();
    this.devices.set(pathname, { ecdh, auth });
    const endpoint = `https://localhost:${(this.server.address() as AddressInfo).port}${pathname}`;
    await asOwner(
      'INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)',
      [user.id, endpoint, ecdh.getPublicKey('base64url'), auth.toString('base64url')],
    );
    return endpoint;
  }

  reset(): void {
    this.deliveries.length = 0;
    this.respond.clear();
    this.devices.clear();
    this.answer = 'corpo que ninguém lê';
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
    rmSync(this.dir, { recursive: true });
  }
}

/** Resolve qualquer nome para esta máquina, no lugar da consulta que recusa a rede interna. */
export const localLookup: LookupFunction = (_host, options, callback) =>
  options.all
    ? callback(null, [{ address: '127.0.0.1', family: 4 }])
    : callback(null, '127.0.0.1', 4);
