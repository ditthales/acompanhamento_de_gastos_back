import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { generateRequestDetails, getVapidHeaders } from 'web-push';
import type { Config } from '../../config.js';
import { publicLookup } from '../../lib/public-lookup.js';
import type { PushTarget } from './repository.js';

const TIMEOUT_MS = 10_000;
/** A assinatura vale 12 horas, e a Apple pede para não trocá-la mais de uma vez por hora. */
const SIGNATURE_REUSE_MS = 6 * 60 * 60 * 1000;

export interface PushResponse {
  status: number;
  /** Segundos que o serviço pediu para esperar. */
  retryAfter: number | undefined;
}

/** `Retry-After` em segundos ou em data. */
export function parseRetryAfter(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return seconds > 0 ? Math.min(seconds, 24 * 60 * 60) : undefined;
}

/**
 * Entrega uma mensagem a um serviço de envio, cifrada para o aparelho (RFC 8291) e assinada (VAPID): o
 * serviço não a lê. A cifra é do `web-push`; o pedido é nosso, para limitar o tempo inteiro, não seguir
 * redirecionamento e não alcançar a rede interna.
 *
 * `options` é para os testes, que recebem em `localhost`.
 */
export class PushSender {
  private readonly signatures = new Map<string, { header: string; until: number }>();

  constructor(
    private readonly vapid: NonNullable<Config['vapid']>,
    private readonly options: { lookup?: LookupFunction; ca?: string; timeoutMs?: number } = {},
  ) {}

  /** Rejeita se o serviço não respondeu. */
  send(
    target: PushTarget,
    payload: string,
    { ttl, topic }: { ttl: number; topic: string | null },
  ): Promise<PushResponse> {
    const { endpoint, p256dh, auth } = target;
    const { method, headers, body } = generateRequestDetails(
      { endpoint, keys: { p256dh, auth } },
      payload,
      { TTL: ttl, urgency: 'high', ...(topic ? { topic } : {}) },
    );
    const url = new URL(endpoint);
    return new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          method,
          headers: { ...headers, Authorization: this.signature(url.origin) },
          lookup: this.options.lookup ?? publicLookup,
          ca: this.options.ca,
          agent: false,
          signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS),
        },
        (res) => {
          // O corpo não interessa, e pode repetir o endereço do aparelho.
          res.destroy();
          resolve({
            status: res.statusCode ?? 0,
            retryAfter: parseRetryAfter(res.headers['retry-after']),
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  private signature(origin: string): string {
    const known = this.signatures.get(origin);
    if (known && known.until > Date.now()) return known.header;
    const { subject, publicKey, privateKey } = this.vapid;
    const header = getVapidHeaders(
      origin,
      subject,
      publicKey,
      privateKey,
      'aes128gcm',
    ).Authorization;
    this.signatures.set(origin, { header, until: Date.now() + SIGNATURE_REUSE_MS });
    return header;
  }
}
