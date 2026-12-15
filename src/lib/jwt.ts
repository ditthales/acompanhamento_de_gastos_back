import { SignJWT, errors, jwtVerify } from 'jose';
import type { Config } from '../config.js';
import { ApiError } from './errors.js';

/** `iss` de todo access token emitido pela API. */
export const JWT_ISSUER = 'gastos-api';

/** Folga para diferença de relógio entre servidores, em segundos. */
const CLOCK_TOLERANCE = 5;

export interface AccessTokens {
  /** Assina um access token `{ sub, iat, exp, iss }`. Sem dados pessoais. */
  sign(userId: string): Promise<string>;
  /**
   * Valida assinatura (só HS256), `exp` e `iss` e devolve o `sub`. Token vencido lança
   * `401 TOKEN_EXPIRED` (o frontend renova e repete); qualquer outro problema, `401
   * UNAUTHENTICATED`.
   */
  verify(token: string): Promise<string>;
}

/** Access tokens (BE-006) com o segredo e a duração da configuração. */
export function createAccessTokens(
  config: Pick<Config, 'jwtSecret' | 'accessTokenTtlSeconds'>,
): AccessTokens {
  const key = new TextEncoder().encode(config.jwtSecret);

  return {
    sign: (userId) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(userId)
        .setIssuer(JWT_ISSUER)
        .setIssuedAt()
        .setExpirationTime(`${config.accessTokenTtlSeconds}s`)
        .sign(key),

    async verify(token) {
      let sub: string | undefined;
      try {
        // `algorithms` fixo impede a troca de algoritmo (`alg: none`, RS/HS confusion).
        const { payload } = await jwtVerify(token, key, {
          issuer: JWT_ISSUER,
          algorithms: ['HS256'],
          clockTolerance: CLOCK_TOLERANCE,
        });
        sub = payload.sub;
      } catch (e) {
        if (e instanceof errors.JWTExpired) throw new ApiError(401, 'TOKEN_EXPIRED');
        throw new ApiError(401, 'UNAUTHENTICATED');
      }
      if (!sub) throw new ApiError(401, 'UNAUTHENTICATED');
      return sub;
    },
  };
}
