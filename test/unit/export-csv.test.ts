import { describe, expect, it } from 'vitest';
import { csvMoney, csvText } from '../../src/modules/export/csv.js';
import { exportFilename } from '../../src/modules/export/service.js';

describe('CSV da exportação (BE-149)', () => {
  it.each([
    [0, '0,00'],
    [5, '0,05'],
    [123456, '1234,56'],
    [-5, '-0,05'],
    [-1000, '-10,00'],
  ])('dinheiro: %i centavos = %s', (cents, text) => {
    expect(csvMoney(cents)).toBe(text);
  });

  it.each([
    [null, ''],
    ['Pão de açúcar', 'Pão de açúcar'],
    ['a;b', '"a;b"'],
    ['disse "oi"', '"disse ""oi"""'],
    ['duas\nlinhas', '"duas\nlinhas"'],
    ['=1+1', "'=1+1"],
    ['+55', "'+55"],
    ['-x', "'-x"],
    ['@soma', "'@soma"],
    ['\t=1', "'\t=1"],
    ['=A;"B"', '"\'=A;""B"""'],
    ['a=b', 'a=b'],
  ])('texto: %j', (text, cell) => {
    expect(csvText(text)).toBe(cell);
  });

  it.each([
    ['Casa', 'gastos-casa-2026-12-22.csv'],
    ['Minhas finanças', 'gastos-minhas-financas-2026-12-22.csv'],
    [' "../x"\r\n ', 'gastos-x-2026-12-22.csv'],
    ['🏠', 'gastos-espaco-2026-12-22.csv'],
    ['a'.repeat(90), `gastos-${'a'.repeat(40)}-2026-12-22.csv`],
  ])('nome do arquivo: %j', (name, filename) => {
    expect(exportFilename(name, '2026-12-22', 'csv')).toBe(filename);
  });
});
