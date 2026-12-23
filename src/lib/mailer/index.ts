import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../../config.js';
import { logMailer } from './log.js';
import { MemoryMailer } from './memory.js';
import { smtpMailer } from './smtp.js';

export interface Mail {
  /** Id da fila. Repetido numa nova tentativa, para o provedor não entregar duas vezes. */
  id: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Quem entrega o e-mail (BE-146). `send` rejeita se o provedor não aceitou. */
export interface Mailer {
  send(mail: Mail): Promise<void>;
  close(): void;
}

/** Com `SMTP_URL`, envia de verdade. Sem ela: lista em memória nos testes, log no resto. */
export function createMailer(
  config: Pick<Config, 'smtp' | 'nodeEnv'>,
  log: FastifyBaseLogger,
): Mailer {
  if (config.smtp) return smtpMailer(config.smtp);
  return config.nodeEnv === 'test' ? new MemoryMailer() : logMailer(log);
}
