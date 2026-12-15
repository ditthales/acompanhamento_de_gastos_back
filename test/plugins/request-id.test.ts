import { isValid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { validRequestId } from '../../src/plugins/request-id.js';
import { buildTestApp } from '../helpers/app.js';

describe('X-Request-Id (BE-010)', () => {
  let app: App;

  beforeEach(async () => {
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('X-Request-Id recebido volta igual na resposta e no corpo do erro', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/nao-existe',
      headers: { 'x-request-id': 'abc-123' },
    });
    expect(res.headers['x-request-id']).toBe('abc-123');
    expect(res.json<{ error: { request_id: string } }>().error.request_id).toBe('abc-123');
  });

  it('sem cabeçalho, volta um ULID', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    const id = res.headers['x-request-id'];
    expect(typeof id).toBe('string');
    expect(isValid(id as string)).toBe(true);
  });

  it('cada requisição sem cabeçalho ganha um id diferente', async () => {
    const a = await app.inject({ method: 'GET', url: '/health' });
    const b = await app.inject({ method: 'GET', url: '/health' });
    expect(a.headers['x-request-id']).not.toBe(b.headers['x-request-id']);
  });

  it('cabeçalho inválido é trocado por um ULID', async () => {
    for (const bad of ['a'.repeat(65), 'com espaço', 'x<script>', 'ç']) {
      const res = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-request-id': bad },
      });
      expect(isValid(res.headers['x-request-id'] as string), bad).toBe(true);
    }
  });

  it('erro de autenticação também leva o X-Request-Id', async () => {
    app.get('/v1/teste', { schema: { summary: 'teste', tags: ['me'] } }, () => ({}));
    const res = await app.inject({
      method: 'GET',
      url: '/v1/teste',
      headers: { 'x-request-id': 'req_42' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-request-id']).toBe('req_42');
  });
});

describe('validRequestId', () => {
  it('aceita até 64 caracteres [A-Za-z0-9-_]', () => {
    expect(validRequestId('abc-123_XYZ')).toBe('abc-123_XYZ');
    expect(validRequestId('a'.repeat(64))).toBe('a'.repeat(64));
  });

  it('recusa vazio, longo demais, caracteres fora da lista e cabeçalho repetido', () => {
    expect(validRequestId(undefined)).toBeUndefined();
    expect(validRequestId('')).toBeUndefined();
    expect(validRequestId('a'.repeat(65))).toBeUndefined();
    expect(validRequestId('a.b')).toBeUndefined();
    expect(validRequestId(['a', 'b'])).toBeUndefined();
  });
});
