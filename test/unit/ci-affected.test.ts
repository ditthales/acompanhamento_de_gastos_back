import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { affected } from '../../scripts/ci/affected.js';

const ALL = { deployScripts: true, deployStack: true };
const NONE = { deployScripts: false, deployStack: false };
const STACK = { deployScripts: false, deployStack: true };

describe('testes do servidor (BE-220)', () => {
  it.each([
    ['uma regra de orçamento', ['src/modules/budgets/service.ts', 'README.md'], NONE],
    ['uma migração', ['migrations/058_x.sql', 'test/db/schema.test.ts'], NONE],
    ['o .nvmrc, que a imagem não usa', ['.nvmrc'], NONE],
    ['um script do servidor', ['deploy/deploy.sh'], ALL],
    ['o teste do servidor', ['deploy/test/stack.sh'], ALL],
    ['o próprio CI', ['.github/workflows/ci.yml'], ALL],
    ['esta regra', ['scripts/ci/affected.ts'], ALL],
    ['a imagem', ['Dockerfile'], STACK],
    ['uma dependência', ['package-lock.json'], STACK],
    ['o login, no meio de outra coisa', ['README.md', 'src/modules/auth/session.ts'], STACK],
    ['a conexão com o banco', ['src/db/pool.ts'], STACK],
    ['um arquivo que a regra não conhece', ['README.md', 'novo.toml'], ALL],
    ['lista vazia', [], ALL],
  ])('%s', (_name, files, expected) => {
    expect(affected(files)).toMatchObject(expected);
  });
});

describe('testes por módulo (BE-221)', () => {
  let root: string;
  const files: Record<string, string> = {
    'src/app.ts': "import './modules/leaf/routes.js';\nimport './modules/top/routes.js';",
    'src/jobs/job.ts': "import { b } from '../modules/base/service.js';",
    'src/modules/base/service.ts': 'export const b = 1;',
    'src/modules/base/types.ts': 'export type T = 1;',
    'src/modules/middle/service.ts': "import {\n  b,\n} from '../base/service.js';",
    'src/modules/top/routes.ts': "const m = await import('../middle/service.js');",
    'src/modules/typed/service.ts': "import type { T } from '../base/types.js';",
    'src/modules/leaf/routes.ts': "export * from '../top/routes.js';",
    'src/modules/untested/x.ts': '',
    'test/app.test.ts': "import '../src/app.js';",
    'test/db/schema.test.ts': '',
    'test/modules/base/a.test.ts': '',
    'test/modules/middle/a.test.ts': '',
    'test/modules/top/a.test.ts': '',
    'test/modules/leaf/a.test.ts': '',
    'test/modules/typed/a.test.ts': "import { b } from '../../../src/modules/leaf/routes.js';",
    'test/modules/typed/b.test.ts': '',
  };
  const ALWAYS = ['test/app.test.ts', 'test/plugins/', 'test/unit/'];
  const folders = (...names: string[]) => names.map((n) => `test/modules/${n}/`);
  const tests = (...changed: string[]) => affected(changed, root).tests;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'affected-'));
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(root, file), content);
    }
  });
  afterAll(() => rmSync(root, { recursive: true }));

  it('módulo que ninguém usa: só ele, e o teste de outro que o importa', () => {
    expect(tests('src/modules/leaf/routes.ts')).toEqual(
      [...ALWAYS, ...folders('leaf'), 'test/modules/typed/a.test.ts'].sort(),
    );
  });

  it('módulo usado por outros: todos no caminho, e as rotinas', () => {
    expect(tests('src/modules/base/service.ts')).toEqual(
      [
        ...ALWAYS,
        ...folders('base', 'leaf', 'middle', 'top'),
        'test/jobs/',
        'test/modules/typed/a.test.ts',
      ].sort(),
    );
  });

  it('só os tipos mudaram: quem importa com `import type` não roda', () => {
    expect(tests('src/modules/base/types.ts')).toEqual([...ALWAYS, ...folders('base')].sort());
  });

  it('arquivo apagado ou renomeado: roda o módulo de onde saiu', () => {
    expect(tests('src/modules/base/antigo.ts', 'src/modules/sumiu/x.ts')).toEqual(
      [...ALWAYS, ...folders('base')].sort(),
    );
  });

  it('só um teste mudou: roda ele; apagado, nada a mais', () => {
    expect(tests('test/db/schema.test.ts', 'test/db/apagado.test.ts')).toEqual(
      [...ALWAYS, 'test/db/schema.test.ts'].sort(),
    );
  });

  it('só documentação: os de sempre', () => {
    expect(tests('README.md', 'evals/perguntas.json', 'deploy/README.md')).toEqual(ALWAYS);
  });

  it.each([
    'migrations/058_x.sql',
    'src/lib/money.ts',
    'src/db/tx.ts',
    'src/app.ts',
    'src/jobs/job.ts',
    'test/helpers/db.ts',
    'test/fixtures/split-cases.json',
    'package-lock.json',
    '.github/workflows/ci.yml',
    'scripts/ci/affected.ts',
    'novo.toml',
    'test/novo.ts',
  ])('%s: todos os testes', (file) => {
    expect(tests('src/modules/leaf/routes.ts', file)).toBeNull();
  });

  it('sem lista: todos os testes', () => {
    expect(tests()).toBeNull();
  });

  it('no projeto de verdade: o agente só ele, e as reservas também o ciclo', () => {
    expect(affected(['src/modules/mcp/server.ts']).tests).not.toContain('test/modules/cycles/');
    expect(affected(['src/modules/goals/repository.ts']).tests).toEqual(
      expect.arrayContaining(['test/modules/goals/', 'test/modules/cycles/', 'test/modules/mcp/']),
    );
  });

  it('todo módulo tem a sua pasta de teste, e toda pasta tem o seu módulo', () => {
    const dirs = (dir: string) => readdirSync(dir).sort();
    // `shared` não tem rota: os módulos que o usam o testam.
    expect(dirs('test/modules')).toEqual(dirs('src/modules').filter((m) => m !== 'shared'));
  });

  it('roda direto no Node, como no CI, e fala a língua do $GITHUB_OUTPUT', () => {
    const run = (input: string) =>
      execFileSync(process.execPath, ['scripts/ci/affected.ts'], {
        input,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
      });
    expect(run('src/modules/budgets/service.ts\n')).toMatch(
      /^deploy_scripts=false\ndeploy_stack=false\ntests=.*test\/modules\/budgets\/ .*\n$/,
    );
    expect(run('')).toBe('deploy_scripts=true\ndeploy_stack=true\ntests=\n');
  });
});
