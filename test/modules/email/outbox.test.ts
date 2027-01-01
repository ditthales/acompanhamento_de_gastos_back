import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { withAnonTx } from '../../../src/db/tx.js';
import type { Mail } from '../../../src/lib/mailer/index.js';
import { MemoryMailer } from '../../../src/lib/mailer/memory.js';
import { BACKOFF_SECONDS, enqueueEmail, Outbox } from '../../../src/modules/email/outbox.js';
import { testConfig } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';

const TO = 'ana@exemplo.com';

interface Row {
  attempts: number;
  has_payload: boolean;
  sent: boolean;
  failed: boolean;
  wait: number;
}

describe('fila de e-mails (BE-146)', () => {
  let app: App;
  let mailer: MemoryMailer;
  let raw: string;

  beforeEach(async () => {
    await resetDb();
    raw = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    app = await buildApp(testConfig({ LOG_LEVEL: 'info' }), { logStream });
    await app.ready();
    mailer = app.mailer as MemoryMailer;
  });

  afterEach(async () => {
    await app.close();
  });

  const enqueue = (to = TO) => withAnonTx((tx) => enqueueEmail(tx, to, 'teste', {}));
  const rows = async () =>
    (
      await asOwner<Row>(
        `SELECT attempts, payload IS NOT NULL AS has_payload, sent_at IS NOT NULL AS sent,
                failed_at IS NOT NULL AS failed,
                round(extract(epoch FROM next_attempt_at - now()))::int AS wait
           FROM email_outbox ORDER BY created_at`,
      )
    ).rows;
  const makeDue = () => asOwner('UPDATE email_outbox SET next_attempt_at = now()');
  const providerDown = () =>
    Object.assign(new Error(`550 <${TO}> recusado`), { code: 'EENVELOPE', responseCode: 550 });

  it('envia uma vez e apaga o conteúdo', async () => {
    await enqueue();
    expect(await rows()).toMatchObject([{ attempts: 0, has_payload: true, sent: false }]);

    await app.outbox.flush();
    await app.outbox.flush();
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: TO, subject: 'Teste de envio do Tudo Acertado' });
    expect(await rows()).toMatchObject([
      { attempts: 1, has_payload: false, sent: true, failed: false },
    ]);
  });

  it('ação desfeita não manda e-mail', async () => {
    await expect(
      withAnonTx(async (tx) => {
        await enqueueEmail(tx, TO, 'teste', {});
        throw new Error('desfaz');
      }),
    ).rejects.toThrow('desfaz');
    await app.outbox.flush();
    expect(mailer.sent).toEqual([]);
  });

  it('provedor fora do ar: tenta de novo depois, com o mesmo id, e sai quando ele volta', async () => {
    await enqueue();
    mailer.failWith = providerDown();
    await app.outbox.flush();
    const [row] = await rows();
    expect(row).toMatchObject({ attempts: 1, has_payload: true, sent: false, failed: false });
    expect(Math.abs(row!.wait - BACKOFF_SECONDS[0])).toBeLessThan(5);

    // Antes da hora, não tenta.
    mailer.failWith = undefined;
    await app.outbox.flush();
    expect(mailer.sent).toEqual([]);

    await makeDue();
    await app.outbox.flush();
    expect(mailer.sent).toHaveLength(1);
    expect(raw).toContain('vai tentar de novo');
    // Nem o endereço que veio no erro do provedor.
    expect(raw).not.toContain(TO);
  });

  it('desiste na 5ª tentativa e apaga o conteúdo', async () => {
    await enqueue();
    mailer.failWith = providerDown();
    for (let i = 1; i <= 5; i++) {
      await makeDue();
      await app.outbox.flush();
      expect(await rows()).toMatchObject([{ attempts: i, failed: i === 5, has_payload: i < 5 }]);
    }
    mailer.failWith = undefined;
    await makeDue();
    await app.outbox.flush();
    expect(mailer.sent).toEqual([]);
    expect(raw).toContain('desistindo');
  });

  it('um e-mail que falha não segura os outros', async () => {
    await enqueue('a@exemplo.com');
    await enqueue('b@exemplo.com');
    const send = mailer.send.bind(mailer);
    mailer.send = (mail: Mail) =>
      mail.to === 'a@exemplo.com' ? Promise.reject(providerDown()) : send(mail);
    await app.outbox.flush();
    expect(mailer.sent.map((m) => m.to)).toEqual(['b@exemplo.com']);
  });

  it('duas instâncias não enviam o mesmo e-mail', async () => {
    for (let i = 0; i < 10; i++) await enqueue(`p${i}@exemplo.com`);
    const slow = new MemoryMailer();
    const send = slow.send.bind(slow);
    slow.send = async (mail) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await send(mail);
    };
    const [one, two] = [new Outbox(slow, app.log), new Outbox(slow, app.log)];
    await Promise.all([one.flush(), two.flush()]);
    expect(slow.sent.map((m) => m.to).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `p${i}@exemplo.com`),
    );
  });

  it('API que caiu durante o envio: tenta de novo, ou desiste se era a última tentativa', async () => {
    await enqueue();
    await asOwner('UPDATE email_outbox SET attempts = 5');
    await app.outbox.flush();
    expect(mailer.sent).toEqual([]);
    expect(await rows()).toMatchObject([{ failed: true, has_payload: false }]);
  });

  it('ao fechar, espera o envio em andamento e marca como enviado', async () => {
    await enqueue('a@exemplo.com');
    await enqueue('b@exemplo.com');
    let release = () => {};
    const send = mailer.send.bind(mailer);
    mailer.send = async (mail) => {
      await new Promise<void>((resolve) => (release = resolve));
      await send(mail);
    };
    void app.outbox.flush();
    await expect.poll(async () => (await rows())[0]?.attempts).toBe(1);
    const closing = app.close();
    release();
    await closing;
    expect(mailer.sent).toHaveLength(1);
    expect((await rows()).map((r) => r.sent)).toEqual([true, false]);
  });
});
