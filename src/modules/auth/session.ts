import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { Config } from '../../config.js';
import type { Tx } from '../../db/tx.js';
import type { AccessTokens } from '../../lib/jwt.js';
import { insertRefreshToken } from './repository.js';

/** O cookie de quando o navegador guardava uma sessão só. A primeira renovação o troca pelo da conta. */
export const LEGACY_REFRESH_COOKIE = 'refresh_token';
const COOKIE_PREFIX = `${LEGACY_REFRESH_COOKIE}_`;
/** Nome do cookie do refresh token: um por conta neste navegador (BE-212, D-050). */
export const refreshCookieName = (userId: string) => COOKIE_PREFIX + userId;
/** Caminho do cookie: só as rotas de `/v1/auth` recebem o refresh token. */
export const REFRESH_COOKIE_PATH = '/v1/auth';
/** `User-Agent` guardado no refresh token, cortado neste tamanho. */
const USER_AGENT_MAX = 200;

/** Contas logadas ao mesmo tempo num navegador (BE-212). Mantém o cabeçalho `Cookie` pequeno. */
export const MAX_BROWSER_ACCOUNTS = 5;
/** Cookies lidos por requisição. A folga é de sessões que já acabaram e do cookie antigo. */
const MAX_COOKIES = 20;

/** Um refresh token que o navegador mandou, e o cookie em que ele veio. */
export interface BrowserToken {
  cookie: string;
  token: string;
}

/** Os refresh tokens de todas as contas deste navegador. O nome do cookie não prova de quem é o token. */
export const readRefreshTokens = (cookies: Record<string, string | undefined>): BrowserToken[] =>
  Object.entries(cookies)
    .flatMap(([cookie, token]) =>
      token && (cookie === LEGACY_REFRESH_COOKIE || cookie.startsWith(COOKIE_PREFIX))
        ? [{ cookie, token }]
        : [],
    )
    .slice(0, MAX_COOKIES);

/** `sha256` do refresh token: é o que fica no banco (`refresh_tokens.token_hash`). */
export const hashRefreshToken = (token: string): Buffer =>
  createHash('sha256').update(token).digest();

export interface SessionDeps {
  config: Pick<Config, 'refreshTokenTtlSeconds'>;
  accessTokens: Pick<AccessTokens, 'sign'>;
}

export interface Session {
  userId: string;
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
    userId,
    accessToken: await deps.accessTokens.sign(userId, familyId),
    refreshToken,
    familyId,
    expiresAt,
  };
}

/**
 * `Set-Cookie` do refresh token da conta: `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth`, com
 * `Domain` de `COOKIE_DOMAIN` e `Max-Age` até o vencimento.
 */
export function setRefreshCookie(
  reply: FastifyReply,
  config: Pick<Config, 'cookieDomain'>,
  { userId, refreshToken, expiresAt }: Session,
): void {
  reply.setCookie(refreshCookieName(userId), refreshToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    domain: config.cookieDomain,
    maxAge: Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / 1000)),
  });
}

/**
 * Apaga um cookie de refresh token no navegador (`Max-Age=0`), com o mesmo `Path` e `Domain` de
 * `setRefreshCookie` (senão o navegador não reconhece o cookie a apagar).
 */
export function clearRefreshCookie(
  reply: FastifyReply,
  config: Pick<Config, 'cookieDomain'>,
  cookie: string,
): void {
  reply.clearCookie(cookie, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    domain: config.cookieDomain,
  });
}
