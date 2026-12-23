import { createTransport } from 'nodemailer';
import type { Mailer } from './index.js';

export interface SmtpConfig {
  url: string;
  /** Remetente: `Tudo Acertado <nao-responda@tudoacertado.com.br>`. */
  from: string;
}

/** Bem menor que a espera até a segunda tentativa (`outbox.ts`): duas não se sobrepõem. */
const TIMEOUT_MS = 10_000;

/**
 * Envio por SMTP autenticado. `smtp://` exige STARTTLS e `smtps://` já começa cifrado. Só os testes
 * usam `?tls=off`.
 */
export function smtpMailer({ url, from }: SmtpConfig): Mailer {
  const { protocol, hostname, port, username, password, searchParams } = new URL(url);
  const secure = protocol === 'smtps:';
  const plain = searchParams.get('tls') === 'off';
  const transport = createTransport({
    host: hostname,
    port: Number(port) || (secure ? 465 : 587),
    secure,
    requireTLS: !secure && !plain,
    ignoreTLS: plain,
    ...(username
      ? { auth: { user: decodeURIComponent(username), pass: decodeURIComponent(password) } }
      : {}),
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  const domain = /@([^@>\s]+)>?$/.exec(from)?.[1] ?? hostname;

  return {
    send: async ({ id, to, subject, text, html }) => {
      await transport.sendMail({
        from,
        // Como objeto, o endereço não é interpretado: não dá para embutir outro destinatário.
        to: { name: '', address: to },
        subject,
        text,
        html,
        messageId: `<${id}@${domain}>`,
        headers: { 'Resend-Idempotency-Key': id, 'Auto-Submitted': 'auto-generated' },
      });
    },
    close: () => transport.close(),
  };
}
