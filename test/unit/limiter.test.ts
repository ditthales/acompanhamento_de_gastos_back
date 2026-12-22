import { describe, expect, it } from 'vitest';
import { Limiter } from '../../src/lib/limiter.js';
import { argonLimiter, hashPassword, verifyPassword } from '../../src/lib/password.js';

describe('Limiter (BE-132)', () => {
  it('nunca passa do máximo, atende na ordem e devolve cada resultado', async () => {
    const limiter = new Limiter(2);
    const started: number[] = [];
    let most = 0;

    const results = await Promise.all(
      [30, 5, 5, 5, 5].map((ms, i) =>
        limiter.run(async () => {
          started.push(i);
          most = Math.max(most, limiter.active);
          await new Promise((resolve) => setTimeout(resolve, ms));
          return i;
        }),
      ),
    );

    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
    expect(limiter.active).toBe(0);
  });

  it('tarefa que falha libera a vaga', async () => {
    const limiter = new Limiter(1);
    const failed = limiter.run(() => Promise.reject(new Error('falhou')));
    const next = limiter.run(() => Promise.resolve('ok'));

    await expect(failed).rejects.toThrow('falhou');
    expect(await next).toBe('ok');
    expect(limiter.active).toBe(0);
  });

  it('hash e verificação de senha: no máximo 4 ao mesmo tempo', async () => {
    const stored = await hashPassword('uma-senha-qualquer');
    let most = 0;
    const timer = setInterval(() => (most = Math.max(most, argonLimiter.active)), 1);
    try {
      const results = await Promise.all(
        Array.from({ length: 24 }, (_, i) =>
          i % 2 ? hashPassword(`senha-${i}`) : verifyPassword(stored, 'uma-senha-qualquer'),
        ),
      );
      expect(results.filter((r) => r === true)).toHaveLength(12);
    } finally {
      clearInterval(timer);
    }
    expect(most).toBe(4);
    expect(argonLimiter.active).toBe(0);
  });
});
