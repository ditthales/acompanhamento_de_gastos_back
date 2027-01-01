import { createPublicKey, verify } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { withAnonTx } from '../../../src/db/tx.js';
import {
  enqueuePush,
  MAX_MESSAGE_BYTES,
  outcomeOf,
  PUSH_BACKOFF_SECONDS,
  PushOutbox,
  type PushMessage,
} from '../../../src/modules/push/outbox.js';
import { parseRetryAfter, PushSender, topicHeader } from '../../../src/modules/push/sender.js';
import { login, testConfig } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeUser } from '../../helpers/factories.js';
import { FakePushService, localLookup, makeDevice, TEST_VAPID } from '../../helpers/push.js';

interface Row {
  path: string;
  attempts: number;
  has_payload: boolean;
  sent: boolean;
  failed: boolean;
  wait: number;
}

const HOUR = 60 * 60 * 1000;

describe('fila de notificações (BE-201)', () => {
  let service: FakePushService;
  let app: App;
  let raw: string;
  let user: { id: string };
  let outbox: PushOutbox;

  beforeAll(async () => {
    service = await new FakePushService().start();
  });
  afterAll(() => service.stop());

  beforeEach(async () => {
    await resetDb();
    service.reset();
    raw = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    app = await buildApp(testConfig({ LOG_LEVEL: 'info', ...TEST_VAPID }), { logStream });
    await app.ready();
    user = await makeUser();
    outbox = newOutbox();
  });
  afterEach(() => app.close());

  const newOutbox = (options = {}) =>
    new PushOutbox(
      new PushSender(app.config.vapid!, { ca: service.ca, lookup: localLookup, ...options }),
      app.config.appUrl,
      app.log,
    );
  const message = (overrides: Partial<PushMessage> = {}): PushMessage => ({
    title: 'Aluguel vence hoje',
    body: 'R$ 1.200,00',
    path: '/ciclos/1',
    expires_at: new Date(Date.now() + HOUR),
    ...overrides,
  });
  const enqueue = (overrides?: Partial<PushMessage>) =>
    withAnonTx((tx) => enqueuePush(tx, user.id, message(overrides)));
  const rows = async () =>
    (
      await asOwner<Row>(
        `SELECT '/' || split_part(s.endpoint, '/', 4) AS path, o.attempts,
                o.payload IS NOT NULL AS has_payload, o.sent_at IS NOT NULL AS sent,
                o.failed_at IS NOT NULL AS failed,
                round(extract(epoch FROM o.next_attempt_at - now()))::int AS wait
           FROM push_outbox o JOIN push_subscriptions s ON s.id = o.subscription_id
          ORDER BY s.endpoint, o.created_at`,
      )
    ).rows;
  const makeDue = () => asOwner('UPDATE push_outbox SET next_attempt_at = now()');

  it('entrega cifrada a cada aparelho, no formato declarativo, e apaga o conteúdo', async () => {
    await service.addDevice(user, '/a');
    await service.addDevice(user, '/b');
    await service.addDevice(await makeUser(), '/de-outra-pessoa');
    expect(await enqueue({ topic: 'vencimentos', badge: 3 })).toBe(2);
    await outbox.flush();

    expect(service.deliveries.map((d) => d.path).sort()).toEqual(['/a', '/b']);
    const { headers, message: received } = service.deliveries[0]!;
    expect(received).toEqual({
      web_push: 8030,
      notification: {
        title: 'Aluguel vence hoje',
        body: 'R$ 1.200,00',
        lang: 'pt-BR',
        navigate: `http://localhost:5173/ciclos/1?conta=${user.id}`,
        tag: 'vencimentos',
      },
      app_badge: '3',
    });
    expect(headers).toMatchObject({
      'content-encoding': 'aes128gcm',
      topic: topicHeader('vencimentos'),
    });
    expect(Number(headers.ttl)).toBeGreaterThan(3500);
    expect(Number(headers.ttl)).toBeLessThanOrEqual(3600);
    expect(await rows()).toMatchObject([
      { path: '/a', sent: true, has_payload: false, attempts: 1 },
      { path: '/b', sent: true, has_payload: false, attempts: 1 },
    ]);

    await outbox.flush();
    expect(service.deliveries).toHaveLength(2);
  });

  describe('com duas contas no aparelho (BE-213)', () => {
    let bia: { id: string };
    beforeEach(async () => {
      bia = await makeUser();
      await asOwner(`UPDATE users SET display_name = CASE WHEN id = $1 THEN 'Ana' ELSE 'Bia' END`, [
        user.id,
      ]);
      await service.addDevice(user, '/a');
      await service.addDevice(bia, '/a');
    });
    const both = async () => {
      for (const [who, title] of [
        [user, 'da Ana'],
        [bia, 'da Bia'],
      ] as const) {
        await withAnonTx((tx) =>
          enqueuePush(tx, who.id, message({ title, path: '/ciclos/1?espaco=x', badge: 3 })),
        );
      }
    };

    it('cada aviso diz de quem é, abre a conta certa e não mexe no número do ícone', async () => {
      await both();
      await outbox.flush();
      const received = service.deliveries
        .map((d) => d.message as { notification: { title: string } })
        .sort((a, b) => a.notification.title.localeCompare(b.notification.title));
      expect(received).toEqual(
        (
          [
            ['da Ana', 'Ana', user.id],
            ['da Bia', 'Bia', bia.id],
          ] as const
        ).map(([title, name, id]) => ({
          web_push: 8030,
          notification: {
            title,
            body: `R$ 1.200,00\nConta de ${name}`,
            lang: 'pt-BR',
            navigate: `http://localhost:5173/ciclos/1?espaco=x&conta=${id}`,
          },
        })),
      );
    });

    it('sem texto, a linha da conta é o texto', async () => {
      const { title, path, expires_at } = message();
      await withAnonTx((tx) => enqueuePush(tx, user.id, { title, path, expires_at }));
      await outbox.flush();
      expect(service.deliveries[0]!.message).toMatchObject({
        notification: { body: 'Conta de Ana' },
      });
    });

    it('quem saiu entre a fila e o envio já não conta', async () => {
      await both();
      await asOwner('DELETE FROM push_subscriptions WHERE user_id = $1', [bia.id]);
      await outbox.flush();
      expect(service.deliveries.map((d) => d.message)).toMatchObject([
        { notification: { title: 'da Ana', body: 'R$ 1.200,00' }, app_badge: '3' },
      ]);
    });

    it('410 apaga o aparelho das duas', async () => {
      service.respond.set('/a', 410);
      await enqueue();
      await outbox.flush();
      expect((await asOwner('SELECT 1 FROM push_subscriptions')).rows).toEqual([]);
    });
  });

  it('assina com a chave do servidor, para aquele serviço, e reaproveita a assinatura', async () => {
    const endpoint = await service.addDevice(user, '/a');
    await enqueue();
    await enqueue();
    await outbox.flush();
    const [first, second] = service.deliveries.map((d) => d.headers.authorization!);
    expect(second).toBe(first);
    const [, jwt, k] = /^vapid t=(\S+), k=(\S+)$/.exec(first!)!;
    expect(k).toBe(TEST_VAPID.VAPID_PUBLIC_KEY);
    const [head, claims, signature] = jwt!.split('.');
    const point = Buffer.from(k!, 'base64url');
    const key = createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${head}.${claims}`),
        { key, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
    const body = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { exp: number };
    expect(body).toMatchObject({ aud: new URL(endpoint).origin, sub: TEST_VAPID.VAPID_SUBJECT });
    expect(body.exp * 1000 - Date.now()).toBeLessThan(24 * HOUR);
  });

  it('se a transação de quem chamou desfaz, nada sai', async () => {
    await service.addDevice(user, '/a');
    await expect(
      withAnonTx(async (tx) => {
        await enqueuePush(tx, user.id, message());
        throw new Error('desfaz');
      }),
    ).rejects.toThrow('desfaz');
    await outbox.flush();
    expect(service.deliveries).toEqual([]);
  });

  it.each([404, 410])('%i apaga o aparelho, e os outros recebem', async (status) => {
    await service.addDevice(user, '/a');
    await service.addDevice(user, '/b');
    service.respond.set('/a', status);
    await enqueue();
    await enqueue();
    await outbox.flush();
    expect(service.deliveries.filter((d) => d.path === '/b')).toHaveLength(2);
    expect(await rows()).toMatchObject([
      { path: '/b', sent: true },
      { path: '/b', sent: true },
    ]);
  });

  it.each([400, 401, 403, 413, 302])('%i não repete, e vai para o log em error', async (status) => {
    await service.addDevice(user, '/a');
    service.respond.set('/a', status);
    await enqueue();
    await outbox.flush();
    await makeDue();
    await outbox.flush();
    expect(service.deliveries).toHaveLength(1);
    expect(await rows()).toMatchObject([{ failed: true, has_payload: false }]);
    expect(raw).toMatch(new RegExp(`"level":50.*"status":${status}`));
  });

  it.each(['teste', 'x', 'v-abcdefghijklmnop', 'nove-letr'])(
    'o assunto "%s" chega em um Topic que a Apple aceita (BE-199)',
    async (topic) => {
      await service.addDevice(user, '/a');
      await enqueue({ topic });
      await outbox.flush();
      expect(await rows()).toMatchObject([{ sent: true }]);
      const sent = service.deliveries[0]!.headers.topic as string;
      expect(sent).toMatch(/^[\w-]{32}$/);
      expect(sent).not.toBe(topicHeader(`${topic}2`));
      expect(service.deliveries[0]!.message).toMatchObject({ notification: { tag: topic } });
    },
  );

  it.each([
    ['{"reason":"BadJwtToken"}', 'BadJwtToken'],
    ['{"reason":"https://web.push.apple.com/segredo"}', undefined],
    ['<html>segredo</html>', undefined],
    [`{"reason":"Grande","x":"${'segredo'.repeat(500)}"}`, undefined],
  ])('a recusa vai para o log só com o motivo: %.40s', async (answer, reason) => {
    await service.addDevice(user, '/a');
    service.respond.set('/a', 403);
    service.answer = answer;
    await enqueue();
    await outbox.flush();
    const line = raw.split('\n').find((l) => l.includes('recusada'))!;
    expect((JSON.parse(line) as { reason?: string }).reason).toBe(reason);
    expect(raw).not.toContain('segredo');
  });

  it.each([429, 500, 503])('%i tenta de novo, até 5 vezes', async (status) => {
    await service.addDevice(user, '/a');
    service.respond.set('/a', status);
    await enqueue({ expires_at: new Date(Date.now() + 24 * HOUR) });
    for (const [i, wait] of PUSH_BACKOFF_SECONDS.entries()) {
      await outbox.flush();
      const [row] = await rows();
      expect(row!.attempts).toBe(i + 1);
      const last = i === PUSH_BACKOFF_SECONDS.length - 1;
      expect(row!.failed).toBe(last);
      if (!last) expect(Math.abs(row!.wait - wait)).toBeLessThan(5);
      await makeDue();
    }
    await outbox.flush();
    expect(service.deliveries).toHaveLength(5);
    expect(raw).toContain('desistindo');
  });

  it('respeita o Retry-After, e volta a enviar', async () => {
    await service.addDevice(user, '/a');
    service.respond.set('/a', [429, { 'retry-after': '900' }]);
    await enqueue();
    await outbox.flush();
    expect((await rows())[0]!.wait).toBeGreaterThan(890);
    await outbox.flush();
    expect(service.deliveries).toHaveLength(1);

    service.respond.clear();
    await makeDue();
    await outbox.flush();
    expect(await rows()).toMatchObject([{ sent: true, attempts: 2 }]);
  });

  it('serviço que não responde não atrasa os outros aparelhos', async () => {
    outbox = newOutbox({ timeoutMs: 1500 });
    await service.addDevice(user, '/a');
    service.respond.set('/a', 'mudo');
    for (const p of ['/b', '/c', '/d', '/e', '/f', '/g']) await service.addDevice(user, p);
    await enqueue();
    const flushing = outbox.flush();
    await expect
      .poll(async () => (await rows()).filter((r) => r.sent).length, { timeout: 1200 })
      .toBe(6);
    await flushing;
    expect((await rows())[0]).toMatchObject({ path: '/a', sent: false, failed: false });
    expect(raw).toContain('vai tentar de novo');
  });

  it('vencida sai da fila sem envio', async () => {
    await service.addDevice(user, '/a');
    await enqueue({ expires_at: new Date(Date.now() - 1000) });
    await outbox.flush();
    expect(service.deliveries).toEqual([]);
    expect(await rows()).toMatchObject([{ failed: true, has_payload: false, attempts: 0 }]);
  });

  it('a nova com o mesmo assunto substitui a que ainda não saiu', async () => {
    await service.addDevice(user, '/a');
    await enqueue({ topic: 'x', title: 'velha' });
    await enqueue({ topic: 'y', title: 'outro assunto' });
    await enqueue({ topic: 'x', title: 'nova' });
    await outbox.flush();
    expect(
      service.deliveries
        .map((d) => (d.message as { notification: { title: string } }).notification.title)
        .sort(),
    ).toEqual(['nova', 'outro assunto']);
  });

  it('se a API cai durante o envio, a notificação sai de novo, e não para sempre', async () => {
    await service.addDevice(user, '/a');
    await enqueue();
    // Reservada, e a API caiu antes de saber a resposta.
    await asOwner(`UPDATE push_outbox SET attempts = 1, next_attempt_at = now()`);
    await outbox.flush();
    expect(service.deliveries).toHaveLength(1);

    await enqueue();
    await asOwner(
      `UPDATE push_outbox SET attempts = 5, next_attempt_at = now() WHERE sent_at IS NULL`,
    );
    await outbox.flush();
    expect(service.deliveries).toHaveLength(1);
    expect((await rows())[1]).toMatchObject({ failed: true });
  });

  it('recusa mensagem grande e caminho para fora do app, antes da fila', async () => {
    await service.addDevice(user, '/a');
    await expect(enqueue({ body: 'é'.repeat(MAX_MESSAGE_BYTES / 2) })).rejects.toThrow('grande');
    for (const path of ['//exemplo.com', '/\\exemplo.com', 'https://exemplo.com', '']) {
      await expect(enqueue({ path }), path).rejects.toThrow('caminho inválido');
    }
    await expect(enqueue({ topic: 'com espaço' })).rejects.toThrow('assunto');
    expect(await rows()).toEqual([]);

    // A maior permitida, com o maior nome de conta, passa pelo limite de 4 KB dos serviços.
    await asOwner(`UPDATE users SET display_name = repeat('😀', 40)`);
    await service.addDevice(await makeUser(), '/a');
    const room = MAX_MESSAGE_BYTES - JSON.stringify({ title: '', body: '', path: '/' }).length;
    await enqueue({ title: '', body: 'x'.repeat(room), path: '/' });
    await outbox.flush();
    expect(Number(service.deliveries[0]!.headers['content-length'])).toBeLessThan(4096);
  });

  it('não alcança a rede interna', async () => {
    await service.addDevice(user, '/a');
    await enqueue();
    await new PushOutbox(
      new PushSender(app.config.vapid!, { ca: service.ca }),
      app.config.appUrl,
      app.log,
    ).flush();
    expect(service.deliveries).toEqual([]);
    expect(await rows()).toMatchObject([{ sent: false, attempts: 1 }]);
  });

  it('o log diz só o serviço, a tentativa e o código', async () => {
    await service.addDevice(user, '/segredo-do-aparelho');
    service.respond.set('/segredo-do-aparelho', 500);
    await enqueue();
    await outbox.flush();
    expect(raw).toMatch(/"service":"localhost","attempts":1,"status":500/);
    for (const secret of ['segredo-do-aparelho', 'Aluguel', '1.200', 'corpo que ninguém lê']) {
      expect(raw).not.toContain(secret);
    }
  });

  it('sem as chaves VAPID não há fila', async () => {
    const off = await buildApp(testConfig(), { logger: false });
    await off.ready();
    expect(app.pushOutbox).toBeInstanceOf(PushOutbox);
    expect(off.pushOutbox).toBeUndefined();
    await off.close();
  });

  describe('POST /v1/me/push/test', () => {
    const test = async (endpoint: string, on = app, who = user) =>
      on.inject({
        method: 'POST',
        url: '/v1/me/push/test',
        headers: await login(who),
        payload: { endpoint },
      });

    it('manda só para o aparelho pedido', async () => {
      const endpoint = await service.addDevice(user, '/a');
      await service.addDevice(user, '/b');
      expect((await test(endpoint)).statusCode).toBe(204);
      await outbox.flush();
      expect(service.deliveries).toMatchObject([
        {
          path: '/a',
          message: { notification: { body: 'As notificações estão funcionando.' } },
        },
      ]);
    });

    it('404 para aparelho de outra pessoa ou desconhecido, e 5 por hora', async () => {
      const endpoint = await service.addDevice(user, '/a');
      expect((await test(endpoint, app, await makeUser())).statusCode).toBe(404);
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push((await test(makeDevice().endpoint)).statusCode);
      expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
    });

    it('409 sem as chaves VAPID', async () => {
      const off = await buildApp(testConfig(), { logger: false });
      expect((await test(makeDevice().endpoint, off)).statusCode).toBe(409);
      await off.close();
    });
  });
});

describe('respostas dos serviços de envio (BE-201)', () => {
  it('o que fazer com cada código', () => {
    const outcomes = Object.fromEntries(
      [200, 201, 202, 301, 400, 403, 404, 410, 413, 429, 500, 503].map((s) => [s, outcomeOf(s)]),
    );
    expect(outcomes).toEqual({
      200: 'sent',
      201: 'sent',
      202: 'sent',
      301: 'rejected',
      400: 'rejected',
      403: 'rejected',
      404: 'gone',
      410: 'gone',
      413: 'rejected',
      429: 'retry',
      500: 'retry',
      503: 'retry',
    });
  });

  it('Retry-After em segundos ou em data, com teto de um dia', () => {
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(55);
    expect(parseRetryAfter('99999999')).toBe(86400);
    for (const value of [undefined, '0', 'amanhã', new Date(0).toUTCString()]) {
      expect(parseRetryAfter(value)).toBeUndefined();
    }
  });
});
