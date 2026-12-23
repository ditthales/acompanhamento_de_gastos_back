import { createRequire } from 'node:module';

/**
 * Versão da API, lida do `package.json` no boot. O caminho relativo vale tanto para
 * `src/lib/version.ts` (tsx, testes) quanto para `dist/lib/version.js` (imagem Docker, que
 * copia o `package.json` para a raiz do app).
 */
const pkg = createRequire(import.meta.url)('../../package.json') as { version: string };

export const APP_VERSION: string = pkg.version;

/** Versão com o commit publicado (`0.1.0+3f48a2bb616c`), ou só a versão fora da imagem (BE-142). */
export function buildVersion(gitSha: string | undefined): string {
  return gitSha ? `${APP_VERSION}+${gitSha.slice(0, 12)}` : APP_VERSION;
}

export const BUILD_VERSION: string = buildVersion(process.env.GIT_SHA);
