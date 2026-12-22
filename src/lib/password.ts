import { hash, verify, type Algorithm } from '@node-rs/argon2';
import { Limiter } from './limiter.js';

/** `Algorithm.Argon2id`. O enum é `const` no .d.ts, que não dá para usar com `isolatedModules`. */
const ARGON2ID = 2 as Algorithm;

/**
 * Parâmetros do argon2id: os mínimos recomendados pela OWASP (Password Storage Cheat Sheet,
 * conferidos em dez/2026): m = 19 MiB, t = 2, p = 1. Se mudarem, só `ARGON` muda: o login
 * (BE-012) usa `needsRehash` para refazer os hashes antigos.
 */
export const ARGON = {
  algorithm: ARGON2ID,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

/** Prefixo de todo hash gerado com os parâmetros atuais. */
const CURRENT_PREFIX = `$argon2id$v=19$m=${ARGON.memoryCost},t=${ARGON.timeCost},p=${ARGON.parallelism}$`;

/**
 * No máximo 4 cálculos de Argon2 ao mesmo tempo no processo (BE-132): cada um ocupa um núcleo e
 * 19 MiB. Os outros esperam a vez.
 */
export const argonLimiter = new Limiter(4);

/**
 * Hash argon2id da senha (formato PHC, com sal aleatório). Lento de propósito (~dezenas de ms) e
 * com fila (`argonLimiter`): **não chame com uma transação aberta**, que prenderia a conexão.
 */
export const hashPassword = (password: string): Promise<string> =>
  argonLimiter.run(() => hash(password, ARGON));

/**
 * `true` se a senha confere com o hash. Hash malformado conta como senha errada. Como
 * `hashPassword`, é lento e tem fila: não chame com uma transação aberta.
 */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await argonLimiter.run(() => verify(passwordHash, password));
  } catch {
    return false;
  }
}

/** `true` se o hash não foi gerado com os parâmetros atuais (o login refaz o hash). */
export const needsRehash = (passwordHash: string): boolean =>
  !passwordHash.startsWith(CURRENT_PREFIX);

let dummyHash: Promise<string> | undefined;

/**
 * Hash de uma senha qualquer, com os parâmetros atuais, calculado uma vez só. O login (BE-012)
 * verifica a senha contra ele quando o e-mail não existe, para gastar o mesmo tempo de uma senha
 * errada e não revelar quem tem conta. As rotas de auth chamam no boot, para a primeira
 * tentativa não pagar o hash.
 */
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword('dummy-password-for-timing');
  return dummyHash;
}
