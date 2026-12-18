import { describe, expect, it } from 'vitest';
import { buildPatch } from '../../src/db/patch.js';

describe('buildPatch (BE-025)', () => {
  it('monta o SET só com os campos enviados, numerando a partir de firstParam', () => {
    expect(buildPatch({ name: 'Mãe', notes: undefined, archived_at: null }, 3)).toEqual({
      set: 'name = $3, archived_at = $4',
      values: ['Mãe', null],
    });
  });

  it('null explícito entra (apaga a coluna)', () => {
    expect(buildPatch({ notes: null }, 1)).toEqual({ set: 'notes = $1', values: [null] });
  });

  it('nada enviado: undefined', () => {
    expect(buildPatch({}, 3)).toBeUndefined();
    expect(buildPatch({ name: undefined }, 3)).toBeUndefined();
  });

  it('recusa nome de coluna que não é identificador simples', () => {
    expect(() => buildPatch({ 'name = 1; --': 'x' }, 1)).toThrow(/coluna inválido/);
  });
});
