import { hash, verify, type Algorithm } from '@node-rs/argon2';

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

/** Hash argon2id da senha (formato PHC, com sal aleatório). Lento de propósito (~dezenas de ms). */
export const hashPassword = (password: string): Promise<string> => hash(password, ARGON);

/** `true` se a senha confere com o hash. Hash malformado conta como senha errada. */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

/** `true` se o hash não foi gerado com os parâmetros atuais (o login refaz o hash). */
export const needsRehash = (passwordHash: string): boolean =>
  !passwordHash.startsWith(CURRENT_PREFIX);
