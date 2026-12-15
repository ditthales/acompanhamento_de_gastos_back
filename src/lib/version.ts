import { createRequire } from 'node:module';

/**
 * Versão da API, lida do `package.json` no boot. O caminho relativo vale tanto para
 * `src/lib/version.ts` (tsx, testes) quanto para `dist/lib/version.js` (imagem Docker, que
 * copia o `package.json` para a raiz do app).
 */
const pkg = createRequire(import.meta.url)('../../package.json') as { version: string };

export const APP_VERSION: string = pkg.version;
