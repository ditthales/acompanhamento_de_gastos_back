import { SignJWT, errors, jwtVerify } from 'jose';
import type { Config } from '../config.js';
import { ApiError } from './errors.js';

/** `iss` de todo access token emitido pela API. */
export const JWT_ISSUER = 'gastos-api';

/** Folga para diferença de relógio entre servidores, em segundos. */
const CLOCK_TOLERANCE = 5;

/** O que um access token válido diz sobre quem chama. */
export interface AccessTokenClaims {
  /** `sub`: o id do usuário. */
  userId: string;
  /**
   * `sid`: a família de refresh token da sessão que emitiu o token (BE-016: trocar a senha
   * derruba as outras sessões e mantém esta). Ausente em token sem sessão (testes).
   */
  sessionId?: string;
}

export interface AccessTokens {
  /**
   * Assina um access token `{ sub, sid, iat, exp, iss }` (`sid` só quando há sessão). Sem dados
   * pessoais.
   */
  sign(userId: string, sessionId?: string): Promise<string>;
  /**
   * Valida assinatura (só HS256), `exp` e `iss` e devolve `sub` e `sid`. Token vencido lança
   * `401 TOKEN_EXPIRED` (o frontend renova e repete); qualquer outro problema, `401
   * UNAUTHENTICATED`.
   */
  verify(token: string): Promise<AccessTokenClaims>;
}

/** Access tokens (BE-006) com o segredo e a duração da configuração. */
export function createAccessTokens(
  config: Pick<Config, 'jwtSecret' | 'accessTokenTtlSeconds'>,
): AccessTokens {
  const key = new TextEncoder().encode(config.jwtSecret);

  return {
    sign: (userId, sessionId) =>
      new SignJWT(sessionId ? { sid: sessionId } : {})
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(userId)
        .setIssuer(JWT_ISSUER)
        .setIssuedAt()
        .setExpirationTime(`${config.accessTokenTtlSeconds}s`)
        .sign(key),

    async verify(token) {
      let sub: string | undefined;
      let sid: unknown;
      try {
        // `algorithms` fixo impede a troca de algoritmo (`alg: none`, RS/HS confusion).
        const { payload } = await jwtVerify(token, key, {
          issuer: JWT_ISSUER,
          algorithms: ['HS256'],
          clockTolerance: CLOCK_TOLERANCE,
        });
        sub = payload.sub;
        sid = payload.sid;
      } catch (e) {
        if (e instanceof errors.JWTExpired) throw new ApiError(401, 'TOKEN_EXPIRED');
        throw new ApiError(401, 'UNAUTHENTICATED');
      }
      if (!sub) throw new ApiError(401, 'UNAUTHENTICATED');
      if (sid !== undefined && typeof sid !== 'string') throw new ApiError(401, 'UNAUTHENTICATED');
      return sid === undefined ? { userId: sub } : { userId: sub, sessionId: sid };
    },
  };
}
