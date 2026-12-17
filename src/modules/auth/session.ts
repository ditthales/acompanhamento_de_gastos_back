import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { Config } from '../../config.js';
import type { Tx } from '../../db/tx.js';
import type { AccessTokens } from '../../lib/jwt.js';
import { insertRefreshToken } from './repository.js';

/** Nome do cookie do refresh token. */
export const REFRESH_COOKIE = 'refresh_token';
/** Caminho do cookie: só as rotas de `/v1/auth` recebem o refresh token. */
export const REFRESH_COOKIE_PATH = '/v1/auth';
/** `User-Agent` guardado no refresh token, cortado neste tamanho. */
const USER_AGENT_MAX = 200;

/** `sha256` do refresh token: é o que fica no banco (`refresh_tokens.token_hash`). */
export const hashRefreshToken = (token: string): Buffer =>
  createHash('sha256').update(token).digest();

export interface SessionDeps {
  config: Pick<Config, 'refreshTokenTtlSeconds'>;
  accessTokens: Pick<AccessTokens, 'sign'>;
}

export interface Session {
  accessToken: string;
  /** O token em si: vai só para o cookie, nunca para o banco nem para o log. */
  refreshToken: string;
  familyId: string;
  expiresAt: Date;
}

export interface CreateSessionOptions {
  userAgent?: string | undefined;
  /** Família do refresh token. Sem ela, uma família nova (login e cadastro). */
  familyId?: string;
  /** Vencimento do refresh token. Sem ele, agora + `REFRESH_TOKEN_TTL`. */
  expiresAt?: Date;
}

/**
 * Cria uma sessão: grava um refresh token novo (32 bytes aleatórios, só o hash no banco) e
 * assina o access token. Usado no cadastro (BE-011), no login (BE-012, família nova) e no
 * refresh (BE-013, mesma família e mesmo vencimento). Roda dentro da transação de quem chama.
 */
export async function createSession(
  tx: Tx,
  deps: SessionDeps,
  userId: string,
  options: CreateSessionOptions = {},
): Promise<Session> {
  const refreshToken = randomBytes(32).toString('base64url');
  const familyId = options.familyId ?? randomUUID();
  const expiresAt =
    options.expiresAt ?? new Date(Date.now() + deps.config.refreshTokenTtlSeconds * 1000);

  await insertRefreshToken(tx, {
    userId,
    familyId,
    tokenHash: hashRefreshToken(refreshToken),
    userAgent: options.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
    expiresAt,
  });

  return {
    accessToken: await deps.accessTokens.sign(userId, familyId),
    refreshToken,
    familyId,
    expiresAt,
  };
}

/**
 * `Set-Cookie` do refresh token: `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth`, com
 * `Domain` de `COOKIE_DOMAIN` e `Max-Age` até o vencimento.
 */
export function setRefreshCookie(
  reply: FastifyReply,
  config: Pick<Config, 'cookieDomain'>,
  token: string,
  expiresAt: Date,
): void {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    domain: config.cookieDomain,
    maxAge: Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / 1000)),
  });
}

/**
 * Apaga o cookie do refresh token no navegador (`Max-Age=0`), com o mesmo `Path` e `Domain` de
 * `setRefreshCookie` (senão o navegador não reconhece o cookie a apagar).
 */
export function clearRefreshCookie(
  reply: FastifyReply,
  config: Pick<Config, 'cookieDomain'>,
): void {
  reply.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    domain: config.cookieDomain,
  });
}
