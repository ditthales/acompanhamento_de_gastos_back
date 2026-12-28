/** O primeiro cookie da resposta. `refresh_token=abc; Max-Age=…; Domain=…` → `{ name, value, attrs }` (atributos em minúsculas). */
export const parseSetCookie = (header: unknown) => parseSetCookies(header)[0]!;

/** Todos os da resposta, na ordem em que vieram. */
export const parseSetCookies = (header: unknown) =>
  (Array.isArray(header) ? header : [header]).map((h) => parseOne(String(h)));

function parseOne(header: string) {
  const [pair, ...rest] = header.split(';').map((s) => s.trim());
  const [name, value] = pair!.split('=');
  const attrs = Object.fromEntries(
    rest.map((a) => {
      const [k, v] = a.split('=');
      return [k!.toLowerCase(), v ?? true];
    }),
  );
  return { name, value: value!, attrs };
}
