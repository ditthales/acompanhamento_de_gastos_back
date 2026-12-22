/**
 * Limita quantas tarefas assíncronas rodam ao mesmo tempo; as outras esperam a vez, na ordem de
 * chegada. Vale para um processo.
 */
export class Limiter {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  /** Tarefas rodando agora. */
  get active(): number {
    return this.running;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    // Quem termina passa a vaga direto para o próximo da fila, sem devolvê-la.
    if (this.running < this.max) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
