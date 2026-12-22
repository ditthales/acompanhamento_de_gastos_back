import { describe, expect, it } from 'vitest';
import { fkField, translatePgError } from '../../src/db/errors.js';
import { ApiError } from '../../src/lib/errors.js';

/** Erro falso no formato do `pg` (DatabaseError): `code`, `constraint`, `message`, `detail`. */
function pgError(fields: { code: string; constraint?: string; message?: string; detail?: string }) {
  return Object.assign(new Error(fields.message ?? 'erro do banco'), fields);
}

describe('translatePgError', () => {
  const cases: [
    string,
    Parameters<typeof pgError>[0],
    { status: number; code: string; details?: unknown },
  ][] = [
    [
      '23505 accounts_name_per_ws',
      { code: '23505', constraint: 'accounts_name_per_ws' },
      { status: 409, code: 'DUPLICATE_NAME', details: [{ field: 'name', issue: 'taken' }] },
    ],
    [
      '23505 people_name_per_ws',
      { code: '23505', constraint: 'people_name_per_ws' },
      { status: 409, code: 'DUPLICATE_NAME', details: [{ field: 'name', issue: 'taken' }] },
    ],
    [
      '23505 goals_name_per_ws',
      { code: '23505', constraint: 'goals_name_per_ws' },
      { status: 409, code: 'DUPLICATE_NAME', details: [{ field: 'name', issue: 'taken' }] },
    ],
    [
      '23505 categories_code_per_ws',
      { code: '23505', constraint: 'categories_code_per_ws' },
      { status: 409, code: 'DUPLICATE_CODE', details: [{ field: 'code', issue: 'taken' }] },
    ],
    [
      '23505 cycles_one_open_per_ws',
      { code: '23505', constraint: 'cycles_one_open_per_ws' },
      { status: 409, code: 'OPEN_CYCLE_EXISTS', details: undefined },
    ],
    [
      '23505 cycles_reference_month_per_ws',
      { code: '23505', constraint: 'cycles_reference_month_per_ws' },
      {
        status: 409,
        code: 'REFERENCE_MONTH_TAKEN',
        details: [{ field: 'reference_month', issue: 'taken' }],
      },
    ],
    [
      '23505 users_email_key',
      { code: '23505', constraint: 'users_email_key' },
      { status: 409, code: 'EMAIL_TAKEN', details: [{ field: 'email', issue: 'taken' }] },
    ],
    [
      '23505 *_pkey',
      { code: '23505', constraint: 'transactions_pkey' },
      { status: 409, code: 'DUPLICATE_ID', details: [{ field: 'id', issue: 'taken' }] },
    ],
    [
      '23505 outro índice',
      { code: '23505', constraint: 'people_one_self_per_ws' },
      { status: 409, code: 'CONFLICT' },
    ],
    [
      '23P01',
      { code: '23P01', constraint: 'cycles_workspace_id_daterange_excl' },
      { status: 409, code: 'CYCLE_OVERLAP' },
    ],
    [
      '23503 pelo nome da FK',
      { code: '23503', constraint: 'transactions_workspace_id_account_id_fkey' },
      {
        status: 422,
        code: 'INVALID_REFERENCE',
        details: [{ field: 'account_id', issue: 'not_found' }],
      },
    ],
    [
      '23503 pelo detail',
      {
        code: '23503',
        constraint: 'transactions_workspace_id_counterparty_person_id_fkey',
        detail:
          'Key (workspace_id, counterparty_person_id)=(a, b) is not present in table "people".',
      },
      {
        status: 422,
        code: 'INVALID_REFERENCE',
        details: [{ field: 'counterparty_person_id', issue: 'not_found' }],
      },
    ],
    [
      '23514',
      { code: '23514', constraint: 'accounts_closing_day_check' },
      {
        status: 422,
        code: 'BUSINESS_RULE',
        details: [{ issue: 'accounts_closing_day_check' }],
      },
    ],
    ['42501', { code: '42501' }, { status: 403, code: 'FORBIDDEN' }],
    ['57014', { code: '57014' }, { status: 503, code: 'TIMEOUT' }],
    [
      'P0001 CYCLE_CLOSED',
      { code: 'P0001', message: 'CYCLE_CLOSED' },
      { status: 409, code: 'CYCLE_CLOSED' },
    ],
  ];

  it.each(cases)('%s', (_name, fields, expected) => {
    const translated = translatePgError(pgError(fields));
    expect(translated).toBeInstanceOf(ApiError);
    expect(translated).toMatchObject(expected);
    if ('details' in expected) expect((translated as ApiError).details).toEqual(expected.details);
  });

  it('mensagem em português do catálogo', () => {
    const translated = translatePgError(pgError({ code: '57014' })) as ApiError;
    expect(translated.message).toBe('A operação demorou demais. Tente novamente.');
  });

  it('relança o erro original quando não reconhece', () => {
    for (const fields of [
      { code: 'P0001', message: 'outra coisa' },
      { code: '22P02' },
      { code: '40001' },
    ]) {
      const original = pgError(fields);
      expect(translatePgError(original)).toBe(original);
    }
    const plain = new Error('boom');
    expect(translatePgError(plain)).toBe(plain);
    expect(translatePgError('texto')).toBe('texto');
  });

  it('devolve ApiError como veio', () => {
    const error = new ApiError(404, 'NOT_FOUND');
    expect(translatePgError(error)).toBe(error);
  });
});

describe('fkField', () => {
  it('pega a última coluna da FK', () => {
    expect(fkField({ constraint: 'transactions_workspace_id_split_rule_id_fkey' })).toBe(
      'split_rule_id',
    );
    expect(fkField({ constraint: 'workspaces_created_by_fkey', table: 'workspaces' })).toBe(
      'created_by',
    );
    expect(fkField({ detail: 'Key (created_by)=(x) is not present in table "users".' })).toBe(
      'created_by',
    );
    expect(fkField({ constraint: 'algo_sem_sufixo' })).toBeUndefined();
  });
});
