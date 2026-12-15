import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/errors.js';
import { LOCKOUT_MS, LoginLockout, normalizeEmail } from '../../src/modules/auth/lockout.js';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

const EMAIL = 'ana@exemplo.com';

describe('LoginLockout (BE-010)', () => {
  it('bloqueia na 5ª falha seguida por 15 min', () => {
    const c = clock();
    const lockout = new LoginLockout(c.now);
    for (let i = 0; i < 4; i++) lockout.registerFailure(EMAIL);
    expect(() => lockout.assertNotLocked(EMAIL)).not.toThrow();

    lockout.registerFailure(EMAIL);
    expect(lockout.retryAfterSeconds(EMAIL)).toBe(15 * 60);
    let error: unknown;
    try {
      lockout.assertNotLocked(EMAIL);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      details: [{ issue: 'retry_after', seconds: 900 }],
    });

    c.advance(LOCKOUT_MS - 1000);
    expect(lockout.retryAfterSeconds(EMAIL)).toBe(1);
    c.advance(1000);
    expect(() => lockout.assertNotLocked(EMAIL)).not.toThrow();
    // Bloqueio vencido zera a contagem: uma falha nova não bloqueia de novo.
    lockout.registerFailure(EMAIL);
    expect(lockout.retryAfterSeconds(EMAIL)).toBe(0);
  });

  it('login certo apaga a contagem', () => {
    const lockout = new LoginLockout();
    for (let i = 0; i < 4; i++) lockout.registerFailure(EMAIL);
    lockout.registerSuccess(EMAIL);
    expect(lockout.size).toBe(0);
    for (let i = 0; i < 4; i++) lockout.registerFailure(EMAIL);
    expect(lockout.retryAfterSeconds(EMAIL)).toBe(0);
  });

  it('usa o e-mail normalizado (minúsculas, sem espaços)', () => {
    const lockout = new LoginLockout();
    for (const variant of [
      'Ana@Exemplo.com',
      ' ana@exemplo.com',
      'ANA@EXEMPLO.COM ',
      EMAIL,
      EMAIL,
    ]) {
      lockout.registerFailure(variant);
    }
    expect(lockout.retryAfterSeconds(EMAIL)).toBeGreaterThan(0);
    expect(normalizeEmail('  Ana@Exemplo.COM ')).toBe(EMAIL);
  });

  it('falhas antigas (15 min sem falha nova) deixam de contar', () => {
    const c = clock();
    const lockout = new LoginLockout(c.now);
    for (let i = 0; i < 4; i++) lockout.registerFailure(EMAIL);
    c.advance(LOCKOUT_MS);
    lockout.registerFailure(EMAIL);
    expect(lockout.retryAfterSeconds(EMAIL)).toBe(0);
  });

  it('e-mails diferentes têm contagens separadas', () => {
    const lockout = new LoginLockout();
    for (let i = 0; i < 5; i++) lockout.registerFailure(EMAIL);
    expect(lockout.retryAfterSeconds('bia@exemplo.com')).toBe(0);
  });
});
