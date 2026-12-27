import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: root });

/** Caminho relativo de `file` até `src/db/<module>.js`, como o import apareceria no arquivo. */
function dbImport(file: string, module: 'pool' | 'tx'): string {
  const rel = path.relative(path.dirname(path.join(root, file)), path.join(root, 'src/db'));
  return `${rel === '' ? '.' : rel.startsWith('.') ? rel : `./${rel}`}/${module}.js`;
}

async function restrictedImportErrors(file: string, code: string): Promise<number> {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-imports').length;
}

const importPool = (file: string) =>
  `import { getPool } from '${dbImport(file, 'pool')}';\nexport const pool = getPool;\n`;
const importAnon = (file: string) =>
  `import { withAnonTx } from '${dbImport(file, 'tx')}';\nexport const anon = withAnonTx;\n`;
const importUser = (file: string) =>
  `import { withUserTx } from '${dbImport(file, 'tx')}';\nexport const tx = withUserTx;\n`;

const OUTSIDE = ['src/modules/people/service.ts', 'src/lib/money.ts', 'src/app.ts'];
const INSIDE = ['src/db/lifecycle.ts', 'src/modules/auth/repository.ts'];

describe('regra de lint do pool (BE-004)', () => {
  it.each(OUTSIDE)('proíbe importar o pool em %s', async (file) => {
    expect(await restrictedImportErrors(file, importPool(file))).toBe(1);
  });

  it.each(INSIDE)('permite importar o pool em %s', async (file) => {
    expect(await restrictedImportErrors(file, importPool(file))).toBe(0);
  });

  it.each(OUTSIDE)('proíbe importar withAnonTx em %s', async (file) => {
    expect(await restrictedImportErrors(file, importAnon(file))).toBe(1);
  });

  it.each(INSIDE)('permite importar withAnonTx em %s', async (file) => {
    expect(await restrictedImportErrors(file, importAnon(file))).toBe(0);
  });

  it.each(OUTSIDE)('permite importar withUserTx em %s', async (file) => {
    expect(await restrictedImportErrors(file, importUser(file))).toBe(0);
  });
});

describe('regra de lint das tabelas de agentes, sem RLS (BE-162, BE-165)', () => {
  const errors = async (file: string, code: string) => {
    const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
    return (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-syntax').length;
  };
  const sql = 'SELECT 1 FROM agent_grants WHERE id = $1';

  it.each(['src/modules/people/service.ts', 'src/modules/auth/repository.ts'])(
    'proíbe consultar em %s',
    async (file) => {
      expect(await errors(file, `export const a = '${sql}';\n`)).toBe(1);
      expect(await errors(file, `export const b = \`${sql}\`;\n`)).toBe(1);
    },
  );

  it('permite em src/modules/agents', async () => {
    expect(await errors('src/modules/agents/repository.ts', `export const a = '${sql}';\n`)).toBe(
      0,
    );
  });

  it('cada módulo só consulta as suas', async () => {
    const codes = `export const a = 'DELETE FROM oauth_codes';\n`;
    expect(await errors('src/modules/people/service.ts', codes)).toBe(1);
    expect(await errors('src/modules/agents/repository.ts', codes)).toBe(1);
    expect(await errors('src/modules/oauth/repository.ts', codes)).toBe(0);
    const push = `export const a = 'DELETE FROM push_subscriptions';\n`;
    expect(await errors('src/modules/auth/repository.ts', push)).toBe(1);
    expect(await errors('src/modules/oauth/repository.ts', push)).toBe(1);
    expect(await errors('src/modules/push/repository.ts', push)).toBe(0);
    const passkeys = `export const a = 'SELECT 1 FROM passkeys';\n`;
    expect(await errors('src/modules/auth/repository.ts', passkeys)).toBe(1);
    expect(await errors('src/modules/passkeys/repository.ts', passkeys)).toBe(0);
    expect(await errors('src/modules/oauth/service.ts', `export const a = '${sql}';\n`)).toBe(1);
  });
});
