import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  boolQuery,
  cents,
  color,
  date,
  month,
  multi,
  positiveCents,
  uuid,
} from '../../src/lib/schemas.js';

const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

describe('helpers de schema', () => {
  it('uuid', () => {
    expect(ok(uuid, '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e')).toBe(true);
    expect(ok(uuid, 'nao-e-uuid')).toBe(false);
    expect(ok(uuid, 123)).toBe(false);
  });

  it('cents e positiveCents', () => {
    expect(ok(cents, 12990)).toBe(true);
    expect(ok(cents, -500)).toBe(true);
    expect(ok(cents, 0)).toBe(true);
    expect(ok(cents, 1.5)).toBe(false);
    expect(ok(cents, '100')).toBe(false);
    expect(ok(positiveCents, 1)).toBe(true);
    expect(ok(positiveCents, 0)).toBe(false);
    expect(ok(positiveCents, -1)).toBe(false);
  });

  it('date', () => {
    expect(ok(date, '2026-12-15')).toBe(true);
    expect(ok(date, '2028-02-29')).toBe(true);
    expect(ok(date, '2026-02-29')).toBe(false);
    expect(ok(date, '2026-02-30')).toBe(false);
    expect(ok(date, '2026-13-01')).toBe(false);
    expect(ok(date, '2026-1-01')).toBe(false);
    expect(ok(date, '2026-12-15T00:00:00Z')).toBe(false);
  });

  it('month', () => {
    expect(ok(month, '2026-12-01')).toBe(true);
    expect(ok(month, '2026-12-15')).toBe(false);
    expect(ok(month, '2026-12')).toBe(false);
  });

  it('color', () => {
    expect(ok(color, '#A1b2C3')).toBe(true);
    expect(ok(color, 'A1B2C3')).toBe(false);
    expect(ok(color, '#FFF')).toBe(false);
  });

  it('boolQuery', () => {
    expect(boolQuery.parse('true')).toBe(true);
    expect(boolQuery.parse('false')).toBe(false);
    expect(ok(boolQuery, '1')).toBe(false);
    expect(ok(boolQuery, true)).toBe(false);
  });

  it('multi aceita um valor ou uma lista e sempre devolve lista', () => {
    const schema = z.object({ id: multi(uuid).optional() });
    const a = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
    const b = '4f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
    expect(schema.parse({ id: a })).toEqual({ id: [a] });
    expect(schema.parse({ id: [a, b] })).toEqual({ id: [a, b] });
    expect(schema.parse({})).toEqual({});
    expect(ok(schema, { id: [a, 'x'] })).toBe(false);
  });
});
