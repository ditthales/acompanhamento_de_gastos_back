import { SignJWT } from 'jose';
import { buildApp } from '../../src/app.js';
import { parseConfig, type Config } from '../../src/config.js';
import { workerDb } from './worker-db.js';

export const TEST_JWT_SECRET = 'test-secret-com-pelo-menos-32-caracteres!';
export const JWT_ISSUER = 'gastos-api';

/** Ambiente completo e válido para os testes, apontando para o container. */
export function testEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: workerDb('databaseUrl'),
    MIGRATION_DATABASE_URL: workerDb('migrationDatabaseUrl'),
    JWT_SECRET: TEST_JWT_SECRET,
    ACCESS_TOKEN_TTL: '15m',
    REFRESH_TOKEN_TTL: '30d',
    CORS_ORIGINS: 'http://localhost:5173',
    COOKIE_DOMAIN: 'localhost',
    LOG_LEVEL: 'silent',
    // Exigidas em produção, onde nenhum teste envia de verdade (BE-146).
    ...(overrides.NODE_ENV === 'production'
      ? {
          SMTP_URL: 'smtp://127.0.0.1:1',
          MAIL_FROM: 'teste@exemplo.com',
          API_URL: 'https://api.exemplo.com',
          WEBAUTHN_RP_ID: 'localhost',
        }
      : {}),
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string | undefined> = {}): Config {
  return parseConfig(testEnv(overrides));
}

/** App pronta para `app.inject()`. Lembre de chamar `app.close()` no fim. */
export async function buildTestApp(overrides: Record<string, string | undefined> = {}) {
  return buildApp(testConfig(overrides), { logger: false });
}

/**
 * Cabeçalho `Authorization` com um access token válido para o usuário.
 * Formato do token conforme BE-006: `{ sub, iat, exp, iss: 'gastos-api' }`, sem `sid` (sem
 * sessão: num `PATCH /v1/me` com troca de senha, derruba todas as sessões; ver D-001).
 */
export async function login(user: { id: string }): Promise<{ authorization: string }> {
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(new TextEncoder().encode(TEST_JWT_SECRET));
  return { authorization: `Bearer ${token}` };
}
