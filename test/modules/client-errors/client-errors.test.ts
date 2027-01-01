import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../../src/app.js';
import { scrubRoute, scrubText } from '../../../src/lib/scrub.js';
import { testConfig } from '../../helpers/app.js';

interface LogLine {
  level: number;
  msg: string;
  reqId?: string;
  code?: string;
  client_error?: Record<string, string>;
}

const ID = '00000000-0000-4000-8000-0000000000aa';

describe('POST /v1/client-errors (BE-144)', () => {
  let app: App;
  let raw: string;

  beforeEach(async () => {
    raw = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        raw += chunk.toString();
        cb();
      },
    });
    app = await buildApp(testConfig({ LOG_LEVEL: 'info' }), { logStream });
  });

  afterEach(async () => {
    await app.close();
  });

  const lines = () =>
    raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogLine);
  const received = () => lines().filter((l) => l.msg === 'erro no app');
  const post = (payload: object | string, remoteAddress = '10.0.0.1') =>
    app.inject({
      method: 'POST',
      url: '/v1/client-errors',
      remoteAddress,
      headers: { 'content-type': 'application/json' },
      payload,
    });

  it('sem login: 204 e uma linha em warn, com os campos do erro', async () => {
    const body = {
      message: 'x is undefined',
      stack: 'TypeError: x is undefined\n    at Tela (/assets/index-3f48.js:1:234)',
      route: '/ciclos/:id',
      release: '3f48a2bb616c',
      request_id: '01JF3Q9X2B7Y8Z',
    };
    const res = await post(body);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(received()).toHaveLength(1);
    expect(received()[0]).toMatchObject({
      level: 40,
      reqId: res.headers['x-request-id'],
      client_error: body,
    });
  });

  it('acima de 8 KB: 204, mas descarta', async () => {
    expect((await post({ message: 'x', stack: 'a'.repeat(8000) })).statusCode).toBe(204);
    expect(received()).toHaveLength(1);

    const res = await post({ message: 'grande-demais', stack: 'a'.repeat(8192) });
    expect(res.statusCode).toBe(204);
    expect(received()).toHaveLength(1);
    expect(raw).not.toContain('grande-demais');
    expect(lines().find((l) => l.msg === 'erro do app descartado')?.code).toBe(
      'FST_ERR_CTP_BODY_TOO_LARGE',
    );
  });

  it.each([
    ['sem message', { stack: 'segredo' }],
    ['request_id inválido', { message: 'segredo', request_id: 'a b\n' }],
    ['JSON malformado', '{"message": "segredo'],
  ])('%s: 204, e o conteúdo não vai para o log', async (_name, payload) => {
    expect((await post(payload)).statusCode).toBe(204);
    expect(received()).toEqual([]);
    expect(raw).not.toContain('segredo');
  });

  it('campo desconhecido é ignorado e não vai para o log', async () => {
    expect((await post({ message: 'falhou', state: 'saldo-secreto' })).statusCode).toBe(204);
    expect(received()[0]?.client_error).toEqual({ message: 'falhou' });
    expect(raw).not.toContain('saldo-secreto');
  });

  it('11º no mesmo minuto do mesmo IP: 204, sem linha no log', async () => {
    for (let i = 0; i < 10; i++) await post({ message: 'repetido' });
    expect(received()).toHaveLength(10);
    expect((await post({ message: 'repetido' })).statusCode).toBe(204);
    expect(received()).toHaveLength(10);

    await post({ message: 'outro' }, '10.0.0.2');
    expect(received()).toHaveLength(11);
  });

  it('quebra de linha na mensagem não cria uma linha falsa no log', async () => {
    const fake = '{"level":60,"msg":"linha falsa"}';
    await post({ message: `a\n${fake}\r\n${fake}`, route: `/x\n${fake}`, stack: `b\n${fake}` });
    // Todas as linhas são JSON válido (lines() quebraria) e nenhuma é a falsa.
    expect(lines().map((l) => l.msg)).not.toContain('linha falsa');
    expect(received()).toHaveLength(1);
  });

  it('valor, e-mail, token e busca que vierem no texto são trocados', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_123';
    const text = `falhou para ana@exemplo.com com ${jwt}, R$ 1.234,56 em /v1/x?q=farmacia&limit=5`;
    await post({ message: text, stack: text, route: `/ciclos/${ID}?q=farmacia`, release: text });
    await post({ message: text, stack: text, route: `/ciclos/${ID}?q=farmacia` });
    expect(received()).toHaveLength(1);
    expect(received()[0]?.client_error).toMatchObject({
      message: 'falhou para [email] com [token], [valor] em /v1/x',
      route: '/ciclos/:id',
    });
    expect(raw).not.toMatch(/ana@|eyJ|1\.234|farmacia/);
  });
});

describe('scrubText e scrubRoute', () => {
  it('não mexe em pilhas comuns', () => {
    for (const line of [
      'at f (https://app.tudoacertado.com.br/assets/index-3f48.js:1:23456)',
      'f@https://app.tudoacertado.com.br/assets/index-3f48.js:1:23456',
      'at node_modules/@tanstack/react-query/build/index.js:10:5',
    ]) {
      expect(scrubText(line)).toBe(line);
    }
  });

  it('valores sem R$ também saem', () => {
    expect(scrubText('saldo -1.234,56 e 12,90')).toBe('saldo [valor] e [valor]');
  });

  it('troca ids, números e tokens da rota', () => {
    expect(scrubRoute(`/ciclos/${ID}/pessoas/42#x`)).toBe('/ciclos/:id/pessoas/:id');
    expect(scrubRoute('/convite/AbC123xyzAbC123xyzAbC')).toBe('/convite/:id');
    expect(scrubRoute('/configuracoes-do-espaco-compartilhado')).toBe(
      '/configuracoes-do-espaco-compartilhado',
    );
  });
});
