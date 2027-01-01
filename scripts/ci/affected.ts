/**
 * O que um PR para a `dev` precisa testar, pelos arquivos que ele muda (BE-220, D-059). Nos outros casos, o CI
 * roda tudo. Roda direto no Node, antes do `npm ci`: nada de pacotes aqui.
 *
 * Uso: git diff --name-only HEAD^1 HEAD | node scripts/ci/affected.ts
 * Saída, no formato do `$GITHUB_OUTPUT`: `deploy_scripts=true|false` e `deploy_stack=true|false`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Scripts do servidor, testados num AlmaLinux: `deploy/test/setup-server.sh`. */
const DEPLOY_SCRIPTS = [/^deploy\//, /^\.github\/workflows\/ci\.yml$/, /^scripts\/ci\//];

/** A produção inteira: `deploy/test/stack.sh`, `backup.sh` e `monitoring.sh`. */
const DEPLOY_STACK = [
  ...DEPLOY_SCRIPTS,
  // A imagem.
  /^docker\//,
  /^Dockerfile$/,
  /^\.dockerignore$/,
  /^package(-lock)?\.json$/,
  /^tsconfig.*\.json$/,
  // O que o teste usa de verdade: subir, entrar, excluir a conta, e-mail, notificação e limpeza.
  /^src\/(app|config|server)\.ts$/,
  /^src\/(db|jobs|lib|plugins)\//,
  /^src\/modules\/(auth|email|health|me|push)\//,
];

/** Não mudam nada que os testes do servidor vejam. As migrações rodam todas nos outros testes. */
const NOT_DEPLOY = [
  /\.md$/,
  /^(evals|migrations|scripts|src\/modules|test)\//,
  /^(eslint\.config\.js|vitest\.config\.ts|\.prettier(rc|ignore)|\.gitignore|\.env\.example|\.nvmrc)$/,
  /^docker-compose\.yml$/,
];

export interface Affected {
  deployScripts: boolean;
  deployStack: boolean;
}

export function affected(files: readonly string[]): Affected {
  const some = (patterns: RegExp[]) => files.some((f) => patterns.some((p) => p.test(f)));
  // Sem lista, ou com um arquivo que nenhuma regra conhece, testa tudo.
  const known = [...DEPLOY_STACK, ...NOT_DEPLOY];
  const unsure = files.length === 0 || files.some((f) => !known.some((p) => p.test(f)));
  return {
    deployScripts: unsure || some(DEPLOY_SCRIPTS),
    deployStack: unsure || some(DEPLOY_STACK),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = affected(readFileSync(0, 'utf8').split('\n').filter(Boolean));
  console.log(`deploy_scripts=${result.deployScripts}\ndeploy_stack=${result.deployStack}`);
}
