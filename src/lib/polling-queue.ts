import type { FastifyBaseLogger } from 'fastify';

const POLL_MS = 10_000;

/**
 * O laço de uma fila gravada no banco e enviada pelo próprio processo da API: e-mails (BE-146),
 * notificações (BE-201) e lembretes do dia (BE-202). Cada fila diz em `sendAll` como esvaziar a sua,
 * parando se `stopping`.
 */
export abstract class PollingQueue {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  protected stopping = false;

  constructor(
    private readonly name: string,
    protected readonly log: FastifyBaseLogger,
    private readonly pollMs = POLL_MS,
  ) {}

  protected abstract sendAll(): Promise<void>;

  /** Liga o laço. Só `src/server.ts` chama; os testes usam `flush()`. */
  start(): void {
    this.timer = setInterval(() => void this.flush(), this.pollMs);
    void this.flush();
  }

  /** Para não esperar a próxima volta do laço. Com ele desligado, não faz nada. */
  wake(): void {
    if (this.timer && !this.stopping) void this.flush();
  }

  /** Para o laço e espera o envio em andamento, para ele não se repetir depois. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await this.running;
  }

  /** Envia tudo o que já pode sair. Nunca rejeita. */
  flush(): Promise<void> {
    this.running ??= this.sendAll()
      .catch((err: unknown) => this.log.error({ err }, `a fila de ${this.name} falhou`))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }
}
