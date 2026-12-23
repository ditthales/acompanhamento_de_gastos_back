/**
 * Tira dados pessoais de um texto que vai para o log (BE-144): mensagens e pilhas de erro que vêm do
 * navegador. Os formatos são os que o app usa; é uma segunda camada, o front já não deve mandar isso.
 */
export function scrubText(text: string): string {
  return (
    text
      // Query string e fragmento de URLs: `?q=mercado`, `#token=…`.
      .replace(/[?#][\w.%[\]-]{1,64}=[^\s)"'<>]*/g, '')
      .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, '[token]')
      .replace(/\bBearer\s+\S+/gi, '[token]')
      .replace(/[\w.%+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,4}\.[A-Za-z]{2,24}\b/g, '[email]')
      .replace(/R\$\s*-?[\d.,]+/g, '[valor]')
      .replace(/-?\b\d{1,3}(?:\.?\d{3})*,\d{2}\b/g, '[valor]')
  );
}

/** Caminho da tela, sem query string e com ids e tokens trocados por `:id`. */
export function scrubRoute(route: string): string {
  const path = scrubText(route.split(/[?#]/)[0]!);
  // Número, ou trecho longo com algum dígito (UUID, ULID, token de convite).
  return path.replace(/\/(?:\d+|(?=[^/]*\d)[\w-]{20,})(?=\/|$)/g, '/:id');
}
