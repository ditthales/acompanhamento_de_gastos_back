import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig, parseDuration } from '../src/config.js';
import { testEnv } from './helpers/app.js';
import { TEST_VAPID } from './helpers/push.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function problemsOf(env: Record<string, string | undefined>): string[] {
  try {
    parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error('esperava ConfigError');
}

describe('parseConfig', () => {
  it('aceita a configuração completa', () => {
    const config = parseConfig(
      testEnv({ CORS_ORIGINS: 'https://a.com, https://b.com', PORT: '8080' }),
    );
    expect(config).toMatchObject({
      nodeEnv: 'test',
      accessTokenTtlSeconds: 15 * 60,
      refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
      corsOrigins: ['https://a.com', 'https://b.com'],
      port: 8080,
      dbPoolSize: 10,
      docsEnabled: true,
      trustProxy: false,
    });
  });

  it('TRUST_PROXY liga o trustProxy (BE-010)', () => {
    expect(parseConfig(testEnv({ TRUST_PROXY: 'true' })).trustProxy).toBe(true);
    expect(parseConfig(testEnv({ TRUST_PROXY: '0' })).trustProxy).toBe(false);
    expect(problemsOf(testEnv({ TRUST_PROXY: 'sim' }))).toHaveLength(1);
  });

  it('REGISTRATION_MODE: convite em produção e aberto fora dela, se não for dito (BE-145)', () => {
    expect(parseConfig(testEnv()).registrationMode).toBe('open');
    expect(parseConfig(testEnv({ NODE_ENV: 'production' })).registrationMode).toBe('invite');
    expect(parseConfig(testEnv({ REGISTRATION_MODE: 'closed' })).registrationMode).toBe('closed');
    expect(problemsOf(testEnv({ REGISTRATION_MODE: 'aberto' }))).toHaveLength(1);
  });

  it('SMTP_URL é obrigatória em produção, e pede MAIL_FROM (BE-146)', () => {
    const production = (env: object) => testEnv({ NODE_ENV: 'production', ...env });
    expect(problemsOf(production({ SMTP_URL: undefined }))).toEqual([
      'SMTP_URL: obrigatória em produção',
    ]);
    expect(problemsOf(production({ MAIL_FROM: undefined }))).toEqual([
      'MAIL_FROM: obrigatória com SMTP_URL',
    ]);
    expect(problemsOf(testEnv({ SMTP_URL: 'http://x', MAIL_FROM: 'a@b.c' }))).toHaveLength(1);
    expect(parseConfig(testEnv()).smtp).toBeUndefined();
  });

  it('API_URL é obrigatória em produção; fora dela, a porta local (BE-165)', () => {
    expect(problemsOf(testEnv({ NODE_ENV: 'production', API_URL: undefined }))).toEqual([
      'API_URL: obrigatória em produção',
    ]);
    expect(parseConfig(testEnv()).apiUrl).toBe('http://localhost:3000');
    expect(parseConfig(testEnv({ API_URL: 'https://api.exemplo.com/' })).apiUrl).toBe(
      'https://api.exemplo.com',
    );
  });

  it('WEBAUTHN_RP_ID é obrigatória em produção e precisa cobrir o endereço do app (BE-203)', () => {
    expect(problemsOf(testEnv({ NODE_ENV: 'production', WEBAUTHN_RP_ID: undefined }))).toEqual([
      'WEBAUTHN_RP_ID: obrigatória em produção',
    ]);
    expect(parseConfig(testEnv()).webauthnRpId).toBe('localhost');
    const at = (APP_URL: string) => testEnv({ APP_URL, WEBAUTHN_RP_ID: 'exemplo.com' });
    expect(parseConfig(at('https://app.exemplo.com')).webauthnRpId).toBe('exemplo.com');
    for (const wrong of ['https://app.outro.com', 'https://outroexemplo.com']) {
      expect(problemsOf(at(wrong))).toHaveLength(1);
    }
  });

  it('VAPID: as três ou nenhuma (BE-200)', () => {
    expect(parseConfig(testEnv()).vapid).toBeUndefined();
    expect(parseConfig(testEnv({ ...TEST_VAPID })).vapid).toEqual({
      publicKey: TEST_VAPID.VAPID_PUBLIC_KEY,
      privateKey: TEST_VAPID.VAPID_PRIVATE_KEY,
      subject: TEST_VAPID.VAPID_SUBJECT,
    });
    expect(problemsOf(testEnv({ VAPID_PUBLIC_KEY: TEST_VAPID.VAPID_PUBLIC_KEY }))).toEqual([
      'VAPID_PRIVATE_KEY: obrigatória com as outras VAPID_*',
      'VAPID_SUBJECT: obrigatória com as outras VAPID_*',
    ]);
    for (const wrong of [
      { VAPID_PRIVATE_KEY: 'curta' },
      { VAPID_PUBLIC_KEY: TEST_VAPID.VAPID_PRIVATE_KEY },
      { VAPID_SUBJECT: 'http://app.exemplo.com' },
    ]) {
      expect(problemsOf(testEnv({ ...TEST_VAPID, ...wrong }))).toHaveLength(1);
    }
  });

  it('APP_URL: sem ela, a primeira origem do CORS (BE-146)', () => {
    expect(parseConfig(testEnv()).appUrl).toBe('http://localhost:5173');
    expect(parseConfig(testEnv({ APP_URL: 'https://app.exemplo.com/' })).appUrl).toBe(
      'https://app.exemplo.com',
    );
  });

  it('falha sem DATABASE_URL', () => {
    expect(problemsOf(testEnv({ DATABASE_URL: undefined }))).toEqual([
      'DATABASE_URL: obrigatória e não definida',
    ]);
  });

  it('MIGRATION_DATABASE_URL é opcional para a API, mas precisa ser válida (BE-141)', () => {
    const env = testEnv({ MIGRATION_DATABASE_URL: undefined });
    expect(parseConfig(env).migrationDatabaseUrl).toBeUndefined();
    expect(problemsOf(testEnv({ MIGRATION_DATABASE_URL: 'mysql://x' }))).toHaveLength(1);
  });

  it('trata variável vazia como ausente', () => {
    expect(problemsOf(testEnv({ DATABASE_URL: '' }))).toEqual([
      'DATABASE_URL: obrigatória e não definida',
    ]);
  });

  it('lista todos os problemas de uma vez', () => {
    const problems = problemsOf({ JWT_SECRET: 'curto', ACCESS_TOKEN_TTL: '15 minutos' });
    const names = problems.map((problem) => problem.split(':')[0]);
    expect(names).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'JWT_SECRET',
        'ACCESS_TOKEN_TTL',
        'REFRESH_TOKEN_TTL',
        'CORS_ORIGINS',
        'COOKIE_DOMAIN',
      ]),
    );
    expect(problems).toContain('JWT_SECRET: deve ter pelo menos 32 caracteres');
  });

  it('desliga a documentação em produção por padrão', () => {
    expect(parseConfig(testEnv({ NODE_ENV: 'production' })).docsEnabled).toBe(false);
    expect(parseConfig(testEnv({ NODE_ENV: 'production', DOCS_ENABLED: 'true' })).docsEnabled).toBe(
      true,
    );
  });
});

describe('parseDuration', () => {
  it.each([
    ['45s', 45],
    ['15m', 900],
    ['12h', 43_200],
    ['30d', 2_592_000],
  ])('%s → %i segundos', (value, seconds) => {
    expect(parseDuration(value)).toBe(seconds);
  });

  it.each(['', '15', 'm', '0m', '-1m', '1.5h', '15 min'])('recusa %j', (value) => {
    expect(parseDuration(value)).toBeUndefined();
  });
});

describe('boot do servidor', () => {
  it('sai com código 1 e lista o que falta quando DATABASE_URL não está definida', () => {
    const env = { ...testEnv({ DATABASE_URL: undefined }), PATH: process.env.PATH };
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', path.join(root, 'src/server.ts')],
      { cwd: root, env, encoding: 'utf8', timeout: 20_000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Configuração inválida');
    expect(result.stderr).toContain('DATABASE_URL: obrigatória e não definida');
  });
});
