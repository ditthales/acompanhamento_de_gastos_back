/**
 * `npm run test:affected`: no computador, a mesma escolha de testes de um PR para a `dev` (BE-221), contando o
 * que ainda não teve commit. Argumentos a mais vão para o Vitest.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { affected } from './affected.js';

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
const [base] = git('merge-base', 'origin/dev', 'HEAD');
const files = [
  ...git('diff', '--name-only', '--no-renames', base as string),
  ...git('ls-files', '--others', '--exclude-standard'),
];
if (files.length === 0) {
  console.log('Nada mudou em relação à origin/dev.');
  process.exit(0);
}
const { tests, reasons } = affected(files);
console.log(reasons.join('\n'));
const args = ['vitest', 'run', ...(tests ?? []), ...process.argv.slice(2)];
process.exit(spawnSync('npx', args, { stdio: 'inherit' }).status ?? 1);
