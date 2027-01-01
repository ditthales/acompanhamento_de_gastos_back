import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { affected } from '../../scripts/ci/affected.js';

const ALL = { deployScripts: true, deployStack: true };
const NONE = { deployScripts: false, deployStack: false };
const STACK = { deployScripts: false, deployStack: true };

describe('o que o PR precisa testar no servidor (BE-220)', () => {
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
    expect(affected(files)).toEqual(expected);
  });

  it('roda direto no Node, como no CI, e fala a língua do $GITHUB_OUTPUT', () => {
    const run = (input: string) =>
      execFileSync(process.execPath, ['scripts/ci/affected.ts'], { input, encoding: 'utf8' });
    expect(run('src/modules/budgets/service.ts\n')).toBe(
      'deploy_scripts=false\ndeploy_stack=false\n',
    );
    expect(run('')).toBe('deploy_scripts=true\ndeploy_stack=true\n');
  });
});
