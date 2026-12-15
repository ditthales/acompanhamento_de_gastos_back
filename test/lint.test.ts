import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: root });

const IMPORT_POOL: Record<string, string> = {
  'src/modules/people/service.ts': "import { getPool } from '../../db/pool.js';\n",
  'src/lib/money.ts': "import { getPool } from '../db/pool.js';\n",
  'src/app.ts': "import { getPool } from './db/pool.js';\n",
  'src/db/tx.ts': "import { getPool } from './pool.js';\n",
  'src/modules/auth/repository.ts': "import { getPool } from '../../db/pool.js';\n",
};

async function restrictedImportErrors(file: string): Promise<number> {
  const code = `${IMPORT_POOL[file]}export const pool = getPool;\n`;
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-imports').length;
}

describe('regra de lint do pool (BE-004)', () => {
  it.each(['src/modules/people/service.ts', 'src/lib/money.ts', 'src/app.ts'])(
    'proíbe importar o pool em %s',
    async (file) => {
      expect(await restrictedImportErrors(file)).toBe(1);
    },
  );

  it.each(['src/db/tx.ts', 'src/modules/auth/repository.ts'])(
    'permite importar o pool em %s',
    async (file) => {
      expect(await restrictedImportErrors(file)).toBe(0);
    },
  );
});
