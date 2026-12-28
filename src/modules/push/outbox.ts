import type { FastifyBaseLogger } from 'fastify';
import { withAnonTx, type Tx } from '../../db/tx.js';
import { PollingQueue } from '../../lib/polling-queue.js';
import {
  claimNextPush,
  delayPush,
  deleteDevice,
  failStalePushes,
  insertPush,
  markPushFailed,
  markPushSent,
  type PushRow,
} from './repository.js';
import type { PushResponse, PushSender } from './sender.js';

/** Espera depois de cada tentativa. São 5 em cerca de 3 h: um lembrete só serve no mesmo dia. */
export const PUSH_BACKOFF_SECONDS = [60, 5 * 60, 30 * 60, 2 * 60 * 60, 5 * 60] as const;
/** Envios ao mesmo tempo, para um serviço lento não segurar os outros aparelhos. */
const CONCURRENCY = 5;
/** Os serviços aceitam 4 KB já cifrados. A folga é da cifra e do que `toDeclarative` acrescenta, com o nome da conta. */
export const MAX_MESSAGE_BYTES = 3300;

export interface PushMessage {
  title: string;
  body?: string;
  /** Caminho do app que abre no toque, começando com uma única `/`. */
  path: string;
  /** Número no ícone. `0` o apaga; sem ele, fica como está. */
  badge?: number;
  /** Uma nova com o mesmo assunto substitui a que ainda não foi entregue. */
  topic?: string;
  /** Depois disso, não é mais entregue. */
  expires_at: Date;
}

type StoredMessage = Pick<PushMessage, 'title' | 'body' | 'path' | 'badge'>;

/**
 * Põe uma notificação na fila de cada aparelho da pessoa, ou só no do `endpoint`, na transação da ação
 * que a causou. Só sai se ela fizer COMMIT. Devolve para quantos aparelhos.
 */
export async function enqueuePush(
  tx: Tx,
  userId: string,
  { topic, expires_at, ...message }: PushMessage,
  only: { endpoint?: string } = {},
): Promise<number> {
  // Erros de quem chama, e não da pessoa.
  if (!/^\/(?![/\\])/.test(message.path)) throw new Error(`caminho inválido: ${message.path}`);
  if (topic !== undefined && !/^[\w-]{1,32}$/.test(topic)) throw new Error('assunto inválido');
  if (Buffer.byteLength(JSON.stringify(message)) > MAX_MESSAGE_BYTES) {
    throw new Error('notificação grande demais');
  }
  return insertPush(tx, userId, { payload: message, topic, expiresAt: expires_at, ...only });
}

/**
 * O formato do Declarative Web Push: o iPhone mostra sem depender do service worker, e o do app lê o mesmo
 * JSON nos outros navegadores (FE-158). O `app_badge` é do WebKit, na raiz e como texto; ainda não está na
 * especificação do W3C.
 *
 * `conta` no endereço faz o toque abrir a conta certa (BE-213). Num aparelho com mais de uma, `accountName`
 * diz de quem é o aviso, e o número do ícone não vai: ele é um só, e o de uma apagaria o da outra.
 */
export function toDeclarative(
  appUrl: string,
  { title, body, path, badge }: StoredMessage,
  topic: string | null,
  account: { id: string; name: string | null },
): string {
  const url = new URL(appUrl + path);
  url.searchParams.set('conta', account.id);
  const text = [body, account.name && `Conta de ${account.name}`].filter(Boolean).join('\n');
  return JSON.stringify({
    web_push: 8030,
    notification: {
      title,
      ...(text ? { body: text } : {}),
      lang: 'pt-BR',
      navigate: url.href,
      ...(topic ? { tag: topic } : {}),
    },
    ...(badge === undefined || account.name !== null ? {} : { app_badge: String(badge) }),
  });
}

type Outcome = 'sent' | 'gone' | 'retry' | 'rejected';

/** O que fazer com cada resposta (RFC 8030 e a tabela da Apple). */
export function outcomeOf(status: number): Outcome {
  if (status >= 200 && status < 300) return 'sent';
  if (status === 404 || status === 410) return 'gone';
  if (status === 429 || status >= 500) return 'retry';
  return 'rejected';
}

/** Envia as notificações da fila, no próprio processo da API (BE-201), como a de e-mails. */
export class PushOutbox extends PollingQueue {
  constructor(
    private readonly sender: PushSender,
    private readonly appUrl: string,
    log: FastifyBaseLogger,
  ) {
    super('notificações', log);
  }

  protected async sendAll(): Promise<void> {
    const stale = await withAnonTx((tx) => failStalePushes(tx, PUSH_BACKOFF_SECONDS.length));
    if (stale) this.log.warn({ pushes: stale }, 'notificações vencidas sem envio');
    // `allSettled`: se uma falhar no banco, as outras terminam antes de a fila se dizer parada.
    const workers = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, () => this.sendInTurn()),
    );
    for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
  }

  private async sendInTurn(): Promise<void> {
    while (!this.stopping) {
      const push = await withAnonTx((tx) => claimNextPush(tx, PUSH_BACKOFF_SECONDS));
      if (!push) return;
      await this.deliver(push);
    }
  }

  private async deliver(push: PushRow): Promise<void> {
    const { id, attempts, topic, ttl } = push;
    // Só o domínio: o resto do endereço identifica o aparelho.
    const fields = { push_id: id, service: new URL(push.endpoint).hostname, attempts };
    let response: PushResponse;
    try {
      const payload = toDeclarative(this.appUrl, push.payload as StoredMessage, topic, {
        id: push.user_id,
        name: push.account_name,
      });
      response = await this.sender.send(push, payload, { ttl, topic });
    } catch (error) {
      const { code, name } = error as { code?: unknown; name?: unknown };
      await this.retry(push, { ...fields, code: code ?? name });
      return;
    }

    const { status, retryAfter, reason } = response;
    switch (outcomeOf(status)) {
      case 'sent':
        await withAnonTx((tx) => markPushSent(tx, id));
        this.log.info({ ...fields, status }, 'notificação enviada');
        return;
      case 'gone':
        await withAnonTx((tx) => deleteDevice(tx, push.endpoint));
        this.log.info({ ...fields, status }, 'aparelho não existe mais: apagado');
        return;
      case 'retry':
        await this.retry(push, { ...fields, status, reason }, retryAfter);
        return;
      case 'rejected':
        await withAnonTx((tx) => markPushFailed(tx, id));
        this.log.error({ ...fields, status, reason }, 'notificação recusada pelo serviço de envio');
    }
  }

  private async retry(push: PushRow, fields: object, retryAfter?: number): Promise<void> {
    if (push.attempts >= PUSH_BACKOFF_SECONDS.length) {
      await withAnonTx((tx) => markPushFailed(tx, push.id));
      this.log.error(fields, 'notificação não enviada: desistindo');
      return;
    }
    if (retryAfter) await withAnonTx((tx) => delayPush(tx, push.id, retryAfter));
    this.log.warn(fields, 'notificação não enviada: vai tentar de novo');
  }
}
