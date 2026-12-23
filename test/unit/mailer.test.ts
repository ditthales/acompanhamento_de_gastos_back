import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { smtpMailer } from '../../src/lib/mailer/smtp.js';
import { escapeHtml, render } from '../../src/modules/email/templates.js';

const FROM = 'Tudo Acertado <nao-responda@exemplo.com>';
const MAIL = {
  id: '9b2f6c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b',
  to: 'ana@exemplo.com',
  subject: 'Olá',
  text: 'texto',
  html: '<p>html</p>',
};

describe('modelos de e-mail (BE-146)', () => {
  it('nome com HTML é escapado no HTML e fica como está no texto', () => {
    const name = `<img src=x onerror="alert('x')"> & Cia`;
    const mail = render({
      subject: `Olá, ${name}\r\nBcc: outra@exemplo.com`,
      paragraphs: [`Olá, ${name}.`],
      action: { label: name, url: 'https://exemplo.com/?a=1&b="><script>' },
    });
    expect(mail.html).not.toMatch(/<img|<script|" onerror/);
    expect(mail.html).toContain(escapeHtml(name));
    expect(mail.text).toContain(`Olá, ${name}.`);
    expect(mail.subject).not.toMatch(/[\r\n]/);
  });

  it('não carrega nada de fora', () => {
    const { html } = render({ subject: 'x', paragraphs: ['x'] });
    expect(html).not.toMatch(/<img|<link|url\(|https?:/);
  });
});

describe('envio por SMTP (BE-146)', () => {
  let server: ChildProcess;
  let port: string;
  let output: string;

  beforeEach(async () => {
    output = '';
    server = spawn(process.execPath, ['deploy/test/smtp-mock.mjs']);
    server.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    await once(server.stdout!, 'data');
    port = /porta (\d+)/.exec(output)![1]!;
  });

  afterEach(() => {
    server.kill();
  });

  it('autentica e leva o id que impede a entrega repetida', async () => {
    const url = `smtp://resend:se%2Fnha@127.0.0.1:${port}?tls=off`;
    const mailer = smtpMailer({ url, from: FROM });
    await mailer.send(MAIL);
    mailer.close();
    await expect.poll(() => output).toContain('de resend:se/nha para <ana@exemplo.com>');
    expect(output).toContain(`Resend-Idempotency-Key: ${MAIL.id}`);
    expect(output).toContain(`Message-ID: <${MAIL.id}@exemplo.com>`);
    expect(output).toContain(`From: ${FROM}`);
  });

  it('servidor sem TLS é recusado antes de mandar a senha', async () => {
    const mailer = smtpMailer({ url: `smtp://resend:senha@127.0.0.1:${port}`, from: FROM });
    await expect(mailer.send(MAIL)).rejects.toThrow();
    mailer.close();
    expect(output).not.toContain('de resend');
  });

  it('provedor fora do ar: rejeita', async () => {
    const mailer = smtpMailer({ url: 'smtp://127.0.0.1:1', from: FROM });
    await expect(mailer.send(MAIL)).rejects.toMatchObject({ code: 'ESOCKET' });
    mailer.close();
  });
});
