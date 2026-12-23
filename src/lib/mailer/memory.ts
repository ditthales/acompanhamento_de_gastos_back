import type { Mail, Mailer } from './index.js';

/** Testes: guarda o que seria enviado. `failWith` simula o provedor fora do ar. */
export class MemoryMailer implements Mailer {
  readonly sent: Mail[] = [];
  failWith: Error | undefined;

  send(mail: Mail): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.sent.push(mail);
    return Promise.resolve();
  }

  close(): void {}
}
