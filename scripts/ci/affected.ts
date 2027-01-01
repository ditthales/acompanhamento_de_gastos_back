/**
 * O que um PR para a `dev` precisa testar, pelos arquivos que ele muda (BE-220, BE-221, D-059). Nos outros
 * casos, o CI roda tudo. Roda direto no Node, antes do `npm ci`: nada de pacotes aqui.
 *
 * Uso: git diff --name-only --no-renames HEAD^1 HEAD | node scripts/ci/affected.ts
 * Saída, no formato do `$GITHUB_OUTPUT`:
 *   deploy_scripts=true|false
 *   deploy_stack=true|false
 *   tests=<filtros para o Vitest, separados por espaço; vazio = todos>
 */
import { appendFileSync, existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Patterns = readonly RegExp[];
const matches = (file: string, patterns: Patterns) => patterns.some((p) => p.test(file));

/** Scripts do servidor, testados num AlmaLinux: `deploy/test/setup-server.sh`. */
const DEPLOY_SCRIPTS: Patterns = [/^deploy\//, /^\.github\//, /^scripts\/ci\//];

/** A produção inteira: `deploy/test/stack.sh`, `backup.sh` e `monitoring.sh`. */
const DEPLOY_STACK: Patterns = [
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

/** O que todos os módulos usam: muda, roda a suíte inteira. */
const ALL_TESTS: Patterns = [
  /^\.github\//,
  /^scripts\/ci\//,
  /^(docker|migrations)\//,
  /^package(-lock)?\.json$/,
  /^tsconfig.*\.json$/,
  /^(vitest\.config\.ts|\.nvmrc)$/,
  /^src\/[^/]+\.ts$/,
  /^src\/(db|jobs|lib|plugins)\//,
  /^test\/(fixtures|helpers)\//,
  /^test\/(global-setup|postgres-image)\.ts$/,
];

/** Nenhum teste de módulo depende disto. Os de sempre (`ALWAYS`) cobrem o que for o caso. */
const NO_MODULE_TESTS: Patterns = [
  /\.md$/,
  /^(deploy|evals)\//,
  /^scripts\/[^/]+\.ts$/,
  /^test\/route-roles\.ts$/,
  /^(Dockerfile|docker-compose\.yml|eslint\.config\.js)$/,
  /^\.(dockerignore|env\.example|gitignore|prettierignore|prettierrc)$/,
];

const MODULE = /^src\/modules\/([^/]+)\//;
const TEST_FILE = /^test\/.+\.test\.ts$/;

/** Rodam em todo PR: conferem o app inteiro em poucos segundos. */
const ALWAYS = ['test/unit/', 'test/plugins/'];

/** Importam todos os módulos: seguir por eles marcaria tudo. Mudando eles mesmos, roda tudo. */
const HUBS = new Set(['src/app.ts', 'src/server.ts']);

export interface Affected {
  deployScripts: boolean;
  deployStack: boolean;
  /** Filtros para o Vitest. `null`: todos os testes. */
  tests: string[] | null;
  /** Por que cada parte roda, para o resumo da execução. */
  reasons: string[];
}

/** Arquivo → quem o importa. `import type` não conta: some na compilação e é conferido pelo typecheck. */
export function importers(root: string): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  const files = globSync(['src/**/*.ts', 'test/**/*.test.ts'], { cwd: root });
  for (const file of files.map((f) => f.replaceAll('\\', '/'))) {
    const source = readFileSync(path.join(root, file), 'utf8');
    const specifiers = source.matchAll(
      /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\bfrom\s+)?['"](\.[^'"]+)['"]|\bimport\(\s*['"](\.[^'"]+)['"]/g,
    );
    for (const [, fixed, dynamic] of specifiers) {
      const target = path.posix
        .join(path.posix.dirname(file), (fixed ?? dynamic) as string)
        .replace(/\.js$/, '.ts');
      if (!graph.has(target)) graph.set(target, new Set());
      graph.get(target)?.add(file);
    }
  }
  return graph;
}

function affectedTests(
  files: readonly string[],
  root: string,
): Pick<Affected, 'tests' | 'reasons'> {
  const all = (reason: string) => ({ tests: null, reasons: [`Todos os testes: ${reason}.`] });
  if (files.length === 0) return all('sem a lista do que mudou');
  for (const file of files) {
    if (matches(file, NO_MODULE_TESTS) || MODULE.test(file) || TEST_FILE.test(file)) continue;
    return matches(file, ALL_TESTS)
      ? all(`\`${file}\` é usado por todos`)
      : all(`nenhuma regra conhece \`${file}\``);
  }

  const folders = new Map<string, string>();
  const single = new Set<string>();
  const add = (module: string, reason: string) => {
    if (!folders.has(module)) folders.set(module, reason);
  };
  const graph = importers(root);
  const queue = files.filter((f) => MODULE.test(f));
  for (const file of queue) add(MODULE.exec(file)?.[1] as string, 'mudou');
  const seen = new Set(queue);
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const importer of graph.get(file) ?? []) {
      if (seen.has(importer) || HUBS.has(importer)) continue;
      seen.add(importer);
      const module = MODULE.exec(importer)?.[1];
      if (module) add(module, `usa \`${file}\``);
      if (TEST_FILE.test(importer)) single.add(importer);
      else queue.push(importer);
    }
  }
  for (const file of files) if (TEST_FILE.test(file)) single.add(file);

  const tests = [...folders.keys()]
    .map((module) => `test/modules/${module}/`)
    .filter((folder) => existsSync(path.join(root, folder)));
  // As rotinas (`src/jobs`) não são módulo, mas têm pasta de teste.
  const jobs = [...seen].some((f) => f.startsWith('src/jobs/')) ? ['test/jobs/'] : [];
  const covered = [...ALWAYS, ...jobs, ...tests];
  const always = globSync('test/*.test.ts', { cwd: root }).map((f) => f.replaceAll('\\', '/'));
  return {
    tests: [
      ...covered,
      ...new Set(
        [...always, ...single].filter(
          (f) => !covered.some((folder) => f.startsWith(folder)) && existsSync(path.join(root, f)),
        ),
      ),
    ].sort(),
    reasons: [
      'Testes de sempre: `test/unit`, `test/plugins` e a raiz de `test`.',
      ...[...folders].map(([module, reason]) => `\`${module}\`: ${reason}.`).sort(),
    ],
  };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function affected(files: readonly string[], root = ROOT): Affected {
  const unsure =
    files.length === 0 ||
    files.some(
      (f) =>
        ![DEPLOY_STACK, ALL_TESTS, NO_MODULE_TESTS, [MODULE, /^test\//]].some((p) => matches(f, p)),
    );
  return {
    // Sem lista, ou com um arquivo que nenhuma regra conhece, testa tudo.
    deployScripts: unsure || files.some((f) => matches(f, DEPLOY_SCRIPTS)),
    deployStack: unsure || files.some((f) => matches(f, DEPLOY_STACK)),
    ...affectedTests(files, root),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = affected(readFileSync(0, 'utf8').split('\n').filter(Boolean));
  console.log(
    [
      `deploy_scripts=${result.deployScripts}`,
      `deploy_stack=${result.deployStack}`,
      `tests=${result.tests?.join(' ') ?? ''}`,
    ].join('\n'),
  );
  if (process.env.GITHUB_STEP_SUMMARY) {
    const ran = (yes: boolean) => (yes ? 'roda' : 'pulado, nada que ele usa mudou');
    const lines = [
      ...result.reasons,
      `\`deploy-scripts\`: ${ran(result.deployScripts)}.`,
      `\`deploy-stack\`: ${ran(result.deployStack)}.`,
    ];
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `\n### O que testar\n\n${lines.map((line) => `- ${line}\n`).join('')}`,
    );
  }
}
