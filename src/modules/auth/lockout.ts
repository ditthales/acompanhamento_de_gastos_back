import { ApiError } from '../../lib/errors.js';

/** Falhas seguidas do mesmo e-mail que bloqueiam o login. */
export const LOCKOUT_MAX_FAILS = 5;
/** Tempo de bloqueio depois da 5ª falha seguida. */
export const LOCKOUT_MS = 15 * 60 * 1000;
/** Acima disso, cada falha nova varre as entradas vencidas (limita a memória). */
const SWEEP_THRESHOLD = 10_000;

/** E-mail como o login compara: sem espaços nas pontas e em minúsculas. */
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

interface Entry {
  fails: number;
  lastFailAt: number;
  lockedUntil?: number;
}

/**
 * Bloqueio por falhas seguidas de login do mesmo e-mail (BE-010). O `@fastify/rate-limit` conta
 * por IP; isto cobre quem tenta senhas de uma conta a partir de vários IPs.
 *
 * Uso no login (BE-012), com o e-mail já normalizado:
 *
 * ```ts
 * app.loginLockout.assertNotLocked(email);      // 429 RATE_LIMITED se bloqueado
 * if (!ok) { app.loginLockout.registerFailure(email); throw new ApiError(401, 'INVALID_CREDENTIALS'); }
 * app.loginLockout.registerSuccess(email);
 * ```
 *
 * - Senha errada **ou** e-mail inexistente contam como falha (não revela se o e-mail existe).
 * - Na 5ª falha seguida, bloqueia por 15 min, inclusive para a senha certa.
 * - Login certo apaga a contagem. Bloqueio vencido, ou 15 min sem falha nova, também.
 *
 * Fica em memória: vale para **uma** instância da API (ver README, "Limitações conhecidas").
 */
export class LoginLockout {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxFails = LOCKOUT_MAX_FAILS,
    private readonly lockMs = LOCKOUT_MS,
  ) {}

  /** Segundos que faltam de bloqueio, ou `0` se o e-mail pode tentar. */
  retryAfterSeconds(email: string): number {
    const entry = this.current(normalizeEmail(email));
    if (!entry?.lockedUntil) return 0;
    return Math.ceil((entry.lockedUntil - this.now()) / 1000);
  }

  /** Lança `429 RATE_LIMITED` (com `retry_after`) se o e-mail estiver bloqueado. */
  assertNotLocked(email: string): void {
    const seconds = this.retryAfterSeconds(email);
    if (seconds > 0) {
      throw new ApiError(429, 'RATE_LIMITED', undefined, [{ issue: 'retry_after', seconds }]);
    }
  }

  /** Conta uma falha. Na 5ª seguida, bloqueia o e-mail por 15 min. */
  registerFailure(email: string): void {
    const key = normalizeEmail(email);
    const now = this.now();
    const entry = this.current(key) ?? { fails: 0, lastFailAt: now };
    entry.fails += 1;
    entry.lastFailAt = now;
    if (entry.fails >= this.maxFails) entry.lockedUntil = now + this.lockMs;
    this.entries.set(key, entry);
    if (this.entries.size > SWEEP_THRESHOLD) this.sweep();
  }

  /** Login certo: zera a contagem do e-mail. */
  registerSuccess(email: string): void {
    this.entries.delete(normalizeEmail(email));
  }

  /** Quantos e-mails têm falhas contadas (para testes e diagnóstico). */
  get size(): number {
    return this.entries.size;
  }

  /** A entrada do e-mail, descartando-a se já venceu. */
  private current(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && this.expired(entry)) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private expired(entry: Entry): boolean {
    const now = this.now();
    if (entry.lockedUntil !== undefined) return entry.lockedUntil <= now;
    return now - entry.lastFailAt >= this.lockMs;
  }

  private sweep(): void {
    for (const [key, entry] of this.entries) if (this.expired(entry)) this.entries.delete(key);
  }
}
