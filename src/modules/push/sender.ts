import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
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
  /** Por que o serviço recusou, quando ele diz. Só a Apple diz. */
  reason?: string;
}

/**
 * O assunto como vai no cabeçalho `Topic`: sempre 32 caracteres em base64url. A Apple recusa com `400` o que
 * não decodifica, como `teste`, apesar de a RFC 8030 pedir só o alfabeto (BE-199).
 */
export const topicHeader = (topic: string): string =>
  createHash('sha256').update(topic).digest().subarray(0, 24).toString('base64url');

/** Bem mais do que um motivo ocupa. */
const MAX_ANSWER = 1024;

/** O motivo da recusa. Só uma palavra: o resto da resposta pode repetir o endereço do aparelho. */
async function readReason(res: IncomingMessage): Promise<string | undefined> {
  let answer = '';
  try {
    for await (const chunk of res.setEncoding('utf8')) {
      answer += chunk;
      if (answer.length > MAX_ANSWER) return undefined;
    }
    const { reason } = JSON.parse(answer) as { reason?: unknown };
    return typeof reason === 'string' && /^[A-Za-z]{1,40}$/.test(reason) ? reason : undefined;
  } catch {
    // Sem motivo, ou a resposta parou no meio: o código basta.
    return undefined;
  }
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
      { TTL: ttl, urgency: 'high', ...(topic ? { topic: topicHeader(topic) } : {}) },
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
          const status = res.statusCode ?? 0;
          const retryAfter = parseRetryAfter(res.headers['retry-after']);
          if (status < 400) {
            res.destroy();
            resolve({ status, retryAfter });
            return;
          }
          void readReason(res).then((reason) =>
            resolve({ status, retryAfter, ...(reason && { reason }) }),
          );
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
